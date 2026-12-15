import { randomBytes } from "node:crypto";
import type { Db } from "./db.js";
import type { Lesson, Term } from "./stag.js";
import { human, nowLocal, today } from "./time.js";
import { UserError } from "./tokens.js";

export type Action = "register" | "unregister";
export interface ExamSource {
  terms(): Promise<Term[]>;
  scheduledExams(): Promise<Lesson[]>;
  write(action: Action, termId: number): Promise<string>;
}
interface Pending { action: Action; termId: number; fingerprint: string; expires: number }

const TTL = 5 * 60_000;
const LABEL: Record<Action, string> = { register: "přihlášení", unregister: "odhlášení" };

export const capacity = (t: Term) => t.limit === null ? `${t.taken ?? "?"} přihlášených, bez limitu` : `volno ${Math.max(0, t.limit - (t.taken ?? 0))} z ${t.limit}`;
const free = (t: Term) => (t.limit === null || (t.taken ?? 0) < t.limit) && (t.groupLimit === null || (t.groupTaken ?? 0) < t.groupLimit);
const fingerprint = (t: Term) => [t.subject, t.type, t.start, t.end, t.room, t.examiner].join("|");

export class Exams {
  private pending = new Map<string, Pending>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private stag: ExamSource, private db: Db, private clock: () => number = Date.now) {}

  describe(t: Term): string {
    return [
      `${t.subject} – ${t.type}${t.retake ? " (opravný)" : ""}`,
      `Kdy: ${human(t.start)}${t.end ? `–${t.end.slice(11)}` : ""}`,
      `Kde: ${t.room}`, `Zkoušející: ${t.examiner}`, `Kapacita: ${capacity(t)}`,
      `Odhlásit se lze do: ${human(t.signOffBy)}`, ...(t.note ? [`Poznámka: ${t.note}`] : []),
    ].join("\n");
  }

  /** Čerstvě načte termín a vyhodí chybu, když akce nejde provést. */
  private async check(action: Action, termId: number): Promise<Term> {
    const [terms, scheduled] = await Promise.all([this.stag.terms(), this.stag.scheduledExams()]);
    const t = terms.find((x) => x.id === termId);
    if (!t) throw new UserError(`Termín ${termId} STAG nenabízí. Platná ID vypíše stag_exams. Nic jsem neudělal.`);
    const stop = (why: string): never => { throw new UserError(`${why} Nic jsem neudělal.\n\n${this.describe(t)}`); };
    if (action === "unregister") {
      if (!t.registered) stop("Na tento termín nejsi přihlášený.");
      if (!t.canChange) stop(`STAG odhlášení nedovoluje${t.reason ? `: ${t.reason}` : ""}.`);
      return t;
    }
    if (t.registered) stop("Na tento termín už přihlášený jsi.");
    const other = terms.find((x) => x.id !== t.id && x.registered && x.subject === t.subject && x.type === t.type && (x.start ?? "9") >= today());
    if (other) stop(`Už jsi přihlášený na jiný termín téhož předmětu: ${human(other.start)} (ID ${other.id}). Nejdřív se z něj odhlas.`);
    const sched = scheduled.find((l) => l.subject === t.subject && l.type === t.type);
    if (sched) stop(`V rozvrhu už máš termín téhož předmětu a typu: ${human(sched.start)}.`);
    if (!free(t)) stop("Termín je plný.");
    if (!t.canChange) stop(`STAG přihlášení nedovoluje${t.reason ? `: ${t.reason}` : ""}.`);
    return t;
  }

  async preview(action: Action, termId: number): Promise<string> {
    const t = await this.check(action, termId);
    for (const [k, p] of this.pending) if (p.expires <= this.clock()) this.pending.delete(k);
    const id = randomBytes(9).toString("base64url");
    this.pending.set(id, { action, termId, fingerprint: fingerprint(t), expires: this.clock() + TTL });
    return `NÁHLED, zatím se nic nestalo. Akce: ${LABEL[action]}\n\n${this.describe(t)}\n\nconfirmation_id: ${id} (platí 5 minut, jen jednou)\n` +
      "Ukaž náhled uživateli a pokračuj s confirm: true až po jeho výslovném souhlasu.";
  }

  confirm(action: Action, termId: number, confirmationId: string): Promise<string> {
    // ID se spotřebuje hned, ještě před prvním await, takže ho nejde použít dvakrát
    const p = this.pending.get(confirmationId);
    this.pending.delete(confirmationId);
    if (!p || p.expires <= this.clock()) return Promise.reject(new UserError("confirmation_id neplatí nebo vypršelo. Nic jsem neudělal, vyžádej si nový náhled."));
    if (p.action !== action || p.termId !== termId) return Promise.reject(new UserError("confirmation_id patří k jiné akci nebo termínu. Nic jsem neudělal, vyžádej si nový náhled."));
    const run = this.queue.then(() => this.execute(p));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async execute(p: Pending): Promise<string> {
    const t = await this.check(p.action, p.termId);
    if (fingerprint(t) !== p.fingerprint) throw new UserError(`Termín se od náhledu změnil. Nic jsem neudělal, vyžádej si nový náhled.\n\n${this.describe(t)}`);
    const logId = this.db.logStart(nowLocal(), LABEL[p.action], t.id, t.subject, `${t.type} ${human(t.start)}`);
    let reply: string;
    try { reply = await this.stag.write(p.action, p.termId); } catch (e) { reply = `bez odpovědi (${e instanceof Error ? e.message : "chyba spojení"})`; }
    this.db.clearCache();

    const want = p.action === "register";
    let now: Term | undefined;
    try { now = (await this.stag.terms()).find((x) => x.id === p.termId); } catch { /* vyřeší se níž */ }
    if (!now) {
      this.db.logFinish(logId, "NEOVĚŘENO");
      return `NEOVĚŘENO: požadavek na ${LABEL[p.action]} jsem odeslal jednou, ale výsledný stav se nepodařilo načíst. Neopakuj to a zkontroluj stav ve STAGu.\nOdpověď STAGu: ${reply}`;
    }
    const ok = now.registered === want;
    this.db.logFinish(logId, ok ? "OK, ověřeno" : "NEPROVEDENO");
    return ok
      ? `HOTOVO a ověřeno ve STAGu: ${want ? "jsi přihlášený" : "jsi odhlášený"}.\n\n${this.describe(now)}`
      : `NEPROVEDENO: podle STAGu ${want ? "přihlášený nejsi" : "jsi stále přihlášený"}.\nOdpověď STAGu: ${reply}\n\n${this.describe(now)}`;
  }
}
