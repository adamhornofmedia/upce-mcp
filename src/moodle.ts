import type { Db } from "./db.js";
import { fromUnix } from "./time.js";
import { AuthError, type Tokens, UserError } from "./tokens.js";

type Raw = Record<string, any>;
export interface Course { id: number; code: string; name: string }
/** start je vyplněný jen u testů s krátkým oknem (do 4 hodin), tedy psaných v daný čas. */
export interface Deadline { name: string; course: string; subject: string; start: string | null; due: string; kind: string; assignmentId: number | null; url: string | null }

const MOD: Record<string, string> = { assign: "úkol", quiz: "test", workshop: "workshop", forum: "fórum", feedback: "anketa", choice: "hlasování", lesson: "lekce" };
const EVENT: Record<string, string> = { due: "termín odevzdání", close: "uzavírá se", open: "otevírá se", gradingdue: "termín hodnocení" };
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " ", ndash: "–", mdash: "—", apos: "'" };
export function text(html: unknown, max = Infinity): string {
  const s = String(html ?? "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<li[^>]*>/gi, "\n- ").replace(/<(br|\/p|\/div|\/h\d|\/tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&(\w+);/g, (m, n) => ENT[n] ?? m)
    .replace(/[ \t\r ]+/g, " ").replace(/ ?\n[\s]*/g, "\n").trim();
  return s.length > max ? s.slice(0, max).trimEnd() + "…" : s;
}
/** Odkaz použitelný v přihlášeném prohlížeči (bez tokenu). */
export const fileUrl = (u: string): string => u.replace("/webservice/pluginfile.php/", "/pluginfile.php/").replace(/\?.*$/, "");

export class Moodle {
  constructor(private base: string, private tokens: Tokens, private db: Db) {}

  async call(fn: string, params: Record<string, string | number> = {}, token = this.tokens.get("moodle")): Promise<any> {
    if (!token) throw new AuthError("moodle");
    const body = new URLSearchParams({ wstoken: token, wsfunction: fn, moodlewsrestformat: "json" });
    for (const [k, v] of Object.entries(params)) body.set(k, String(v));
    let d: any;
    try { d = await (await fetch(`${this.base}/webservice/rest/server.php`, { method: "POST", body, signal: AbortSignal.timeout(30_000) })).json(); }
    catch { throw new UserError("Moodle teď neodpovídá, zkus to za chvíli."); }
    if (d?.errorcode === "invalidtoken" || d?.errorcode === "accessexception" && /token/i.test(d.message ?? "")) throw new AuthError("moodle");
    if (d?.exception || d?.errorcode) throw new UserError(`Moodle: ${d.message ?? d.errorcode}`);
    return d;
  }

  async whoami(token: string): Promise<number> { return Number((await this.call("core_webservice_get_site_info", {}, token)).userid); }
  async me(): Promise<number> {
    const saved = this.db.get("moodle_userid");
    if (saved) return Number(saved);
    const t = this.tokens.get("moodle");
    if (!t) throw new AuthError("moodle");
    const id = await this.whoami(t);
    this.db.set("moodle_userid", String(id));
    return id;
  }

  async courses(): Promise<Course[]> {
    const d = await this.db.cached("kurzy", 12 * 3600, async () => this.call("core_enrol_get_users_courses", { userid: await this.me() }));
    return d.map((c: Raw) => ({ id: c.id, code: String(c.shortname).trim(), name: text(c.fullname) }));
  }

  async deadlines(fromSec: number, toSec: number): Promise<Deadline[]> {
    const out: Deadline[] = [], opens = await this.quizOpens();
    // pozor: e.instance je v událostech kalendáře ID modulu (cmid), ne ID úkolu nebo testu
    const assignIds = new Map((await this.assignments()).map((a) => [a.cmid, a.id]));
    for (let after = 0, page = 0; page < 10; page++) {
      const d = await this.call("core_calendar_get_action_events_by_timesort", { timesortfrom: Math.floor(fromSec), timesortto: Math.floor(toSec), limitnum: 50, ...(after ? { aftereventid: after } : {}) });
      for (const e of d.events) out.push({
        name: text(e.activityname || e.name), course: text(e.course?.fullname ?? ""), due: fromUnix(e.timesort),
        subject: String(e.course?.shortname ?? "").trim().split(/\s/)[0] ?? "",
        start: e.modulename === "quiz" && e.eventtype === "close" && opens[e.instance] && e.timesort - opens[e.instance]! <= 4 * 3600 ? fromUnix(opens[e.instance]!) : null,
        kind: `${MOD[e.modulename] ?? e.modulename ?? "událost"}, ${EVENT[e.eventtype] ?? e.eventtype}`,
        assignmentId: e.modulename === "assign" ? assignIds.get(e.instance) ?? null : null, url: e.url ?? null,
      });
      if (d.events.length < 50) break;
      after = d.lastid;
    }
    return out;
  }

  /** ID modulu (cmid) → čas otevření. Událost v kalendáři nese jen uzavření. */
  private async quizOpens(): Promise<Record<string, number>> {
    const d = await this.db.cached("testy", 1800, () => this.call("mod_quiz_get_quizzes_by_courses"));
    const out: Record<string, number> = {};
    for (const q of d.quizzes ?? []) if (q.timeopen) { out[q.coursemodule] = q.timeopen; }
    return out;
  }

  async assignments(): Promise<Raw[]> {
    const d = await this.db.cached("ukoly", 1800, () => this.call("mod_assign_get_assignments"));
    return d.courses.flatMap((c: Raw) => c.assignments.map((a: Raw) => ({ ...a, courseName: text(c.fullname) })));
  }
  submission(assignId: number): Promise<any> { return this.call("mod_assign_get_submission_status", { assignid: assignId }); }
  async grades(courseId: number): Promise<Raw[]> {
    return (await this.call("gradereport_user_get_grade_items", { courseid: courseId, userid: await this.me() })).usergrades?.[0]?.gradeitems ?? [];
  }
  contents(courseId: number): Promise<Raw[]> {
    return this.db.cached(`obsah:${courseId}`, 3600, () => this.call("core_course_get_contents", { courseid: courseId }));
  }
}
