import https from "node:https";
import type { Db } from "./db.js";
import { addDays, fromStag, today, toStag, unwrap } from "./time.js";
import { AuthError, type Tokens, UserError } from "./tokens.js";

type Raw = Record<string, any>;
export interface Identity { stagUser: string; osCislo: string }

export interface Term {
  id: number; subject: string; type: string; start: string | null; end: string | null; room: string; examiner: string;
  taken: number | null; limit: number | null; groupTaken: number | null; groupLimit: number | null;
  signOffBy: string | null; signUpBy: string | null; signUpFrom: string | null;
  registered: boolean; canChange: boolean; reason: string | null; note: string | null; retake: boolean;
}
export interface Lesson {
  subject: string; name: string; type: string; isExam: boolean; date: string; start: string; end: string | null;
  room: string; teacher: string; cancelled: boolean; note: string | null;
}
export interface Subject { code: string; name: string; credits: number | null; status: string; recognized: boolean }
export interface Grade {
  code: string; semester: string; state: string | null; recognized: boolean;
  credit: { result: string; date: string | null } | null; hasCredit: boolean;
  final: { result: string; date: string | null; points: string | null; attempt: string | null } | null; finalScale: string | null;
}

export interface SubjectLinks { code: string; name: string; semesters: string; requires: string[]; assumes: string }
export const codes = (v: unknown): string[] => (unwrap(v) ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const num = (v: unknown): number | null => { const s = unwrap(v); const n = s === null ? NaN : Number(s); return Number.isFinite(n) ? n : null; };
const person = (p: Raw | null | undefined) => p ? [p.titulPred, p.jmeno, p.prijmeni].filter(Boolean).join(" ") + (p.titulZa ? `, ${p.titulZa}` : "") : "neuvedeno";
const place = (r: Raw) => [unwrap(r.budova), unwrap(r.mistnost)].filter(Boolean).join(" ") || "neuvedena";

export function parseTerm(r: Raw): Term {
  return {
    id: Number(r.termIdno), subject: `${r.katedra}/${r.predmet}`, type: unwrap(r.typTerminu) ?? "Termín",
    start: fromStag(r.datum, r.casOd), end: fromStag(r.datum, r.casDo), room: place(r), examiner: person(r.ucitel),
    taken: num(r.obsazeni), limit: num(r.limit),
    groupTaken: num(r.skupinaObsazeni), groupLimit: num(r.skupinaLimit),
    signOffBy: fromStag(r.deadlineDatumOdhlaseni), signUpBy: fromStag(r.deadlineDatumPrihlaseni), signUpFrom: fromStag(r.zacatekPrihlasovani),
    registered: r.zapsan === true, canChange: r.lzeZapsatOdepsat === true,
    reason: unwrap(r.textDuvoduProcNelzeZapsatOdepsat) ?? unwrap(r.popisDuvoduProcNelzeZapsatOdepsat),
    note: unwrap(r.poznamka), retake: r.opravny === "A",
  };
}

export function parseLesson(r: Raw): Lesson | null {
  const start = fromStag(r.datum, r.hodinaSkutOd);
  if (!start) return null;
  return {
    subject: `${r.katedra}/${r.predmet}`, name: unwrap(r.nazev) ?? "", type: unwrap(r.typAkce) ?? "", isExam: r.druhAkce === "Z",
    date: start.slice(0, 10), start, end: fromStag(r.datum, r.hodinaSkutDo), room: place(r),
    teacher: unwrap(r.vsichniUciteleJmenaTituly) ?? person(r.ucitel), cancelled: unwrap(r.nekonaSe) !== null && unwrap(r.nekonaSe) !== "N",
    note: unwrap(r.poznamkaRozvrhare),
  };
}

export class Stag {
  constructor(private base: string, private tokens: Tokens, private db: Db) {}

  private auth(): string {
    const t = this.tokens.get("stag");
    if (!t) throw new AuthError("stag");
    return "Basic " + Buffer.from(`${t}:`).toString("base64");
  }

  private async read(service: string, params: Record<string, string>, auth: string | null = this.auth()): Promise<any> {
    const url = `${this.base}/services/rest2/${service}?${new URLSearchParams({ ...params, outputFormat: "JSON" })}`;
    let res: Response;
    try { res = await fetch(url, { headers: auth ? { authorization: auth } : {}, signal: AbortSignal.timeout(30_000) }); }
    catch { throw new UserError("STAG teď neodpovídá, zkus to za chvíli."); }
    const body = await res.text();
    if (res.status === 401) throw new AuthError("stag");
    if (!res.ok) throw new UserError(`STAG vrátil chybu ${res.status}: ${body.slice(0, 200)}`);
    try { return JSON.parse(body); } catch { throw new UserError("STAG vrátil nečekanou odpověď."); }
  }

  /** Kdo je za daným ticketem (pro ověření nového přihlášení). */
  async whoami(ticket: string): Promise<Identity> {
    const d = await this.read("help/getStagUserListForActualUserV2", {}, "Basic " + Buffer.from(`${ticket}:`).toString("base64"));
    const s = (d.stagUserInfo ?? []).find((u: Raw) => u.role === "ST" && u.osCislo);
    if (!s) throw new UserError("Účet nemá ve STAGu roli studenta.");
    return { stagUser: s.userName, osCislo: s.osCislo };
  }
  async me(): Promise<Identity> {
    const saved = this.db.get("stag_identity");
    if (saved) return JSON.parse(saved);
    const t = this.tokens.get("stag");
    if (!t) throw new AuthError("stag");
    const id = await this.whoami(t);
    this.db.set("stag_identity", JSON.stringify(id));
    return id;
  }

  async period(): Promise<{ year: string; semester: string }> {
    const d = await this.db.cached("obdobi", 12 * 3600, () => this.read("kalendar/getAktualniObdobiInfo", {}));
    return { year: String(d.akademRokInteligentne), semester: String(d.semestrInteligentne) };
  }

  /** Vždy čerstvé, nikdy z cache. */
  async terms(): Promise<Term[]> {
    const d = await this.read("terminy/getTerminyProStudenta", { ...(await this.me()) });
    return (d.termin ?? []).map(parseTerm);
  }

  async schedule(from: string, to: string, fresh = false): Promise<Lesson[]> {
    const me = await this.me();
    // po týdnech, aby se opakovaná výuka vrátila s konkrétním datem pro každý týden
    const out: Lesson[] = [];
    for (let a = from; a <= to; a = addDays(a, 7)) {
      const b = addDays(a, 6) < to ? addDays(a, 6) : to;
      const load = () => this.read("rozvrhy/getRozvrhByStudent", { ...me, datumOd: toStag(a), datumDo: toStag(b) });
      const d = fresh ? await load() : await this.db.cached(`rozvrh:${a}:${b}`, 6 * 3600, load);
      for (const r of d.rozvrhovaAkce ?? []) {
        const l = parseLesson(r);
        if (l && l.date >= a && l.date <= b) out.push(l);
      }
    }
    return out.sort((x, y) => x.start.localeCompare(y.start));
  }

  /** Zkoušky a zápočty z rozvrhu ode dneška. Obsahuje i termíny, které getTerminyProStudenta už nevrací. */
  async scheduledExams(days = 120): Promise<Lesson[]> {
    const d = await this.read("rozvrhy/getRozvrhByStudent", { ...(await this.me()), datumOd: toStag(today()), datumDo: toStag(addDays(today(), days)) });
    return (d.rozvrhovaAkce ?? []).map(parseLesson).filter((l: Lesson | null): l is Lesson => !!l?.isExam && l.date >= today());
  }

  async subjects(year: string, semester: string): Promise<Subject[]> {
    const me = await this.me();
    const d = await this.db.cached(`predmety:${year}:${semester}`, 24 * 3600, () => this.read("predmety/getPredmetyByStudent", { ...me, rok: year, semestr: semester }));
    const st: Record<string, string> = { A: "povinný", B: "povinně volitelný", C: "volitelný" };
    return (d.predmetStudenta ?? []).map((p: Raw) => ({
      code: `${p.katedra}/${p.zkratka}`, name: p.nazev, credits: num(p.kredity), status: st[p.statut] ?? p.statut ?? "", recognized: p.uznano === "A",
    }));
  }

  async grades(year: string, semester?: string): Promise<Grade[]> {
    const d = await this.read("znamky/getZnamkyByStudent", { ...(await this.me()), rok: year, ...(semester ? { semestr: semester } : {}) });
    return (d.student_na_predmetu ?? []).map((z: Raw): Grade => {
      const zk = unwrap(z.zk_hodnoceni), zp = unwrap(z.zppzk_hodnoceni);
      return {
        code: `${z.katedra}/${z.zkratka}`, semester: z.semestr, state: unwrap(z.stavAbsolvovani), recognized: z.predmetUznany === "A",
        hasCredit: num(z.zppzk_tyhoidno) !== null, credit: zp ? { result: zp, date: fromStag(z.zppzk_datum) } : null,
        finalScale: unwrap(z.zk_typ_hodnoceni), final: zk ? { result: zk, date: fromStag(z.zk_datum), points: unwrap(z.zk_body), attempt: unwrap(z.zk_pokus) } : null,
      };
    });
  }

  /** Najde předmět podle kódu (KAT/ALG), zkratky (ALG) nebo části názvu. Veřejná služba, nepotřebuje přihlášení. */
  async findSubjects(query: string, year: string): Promise<{ code: string; name: string }[]> {
    const q = query.trim(), [dept, short] = q.includes("/") ? q.toUpperCase().split("/") as [string, string] : [null, null];
    const find = async (p: Record<string, string>) => ((await this.read("predmety/najdiPredmety", { ...p, rok: year, lang: "cs" }, null)).predmetKatedry ?? [])
      .map((x: Raw) => ({ code: `${x.katedra}/${x.zkratka}`, name: String(x.nazev) }));
    if (dept !== null) return (await find({ pracoviste: dept, zkratka: short })).filter((x: { code: string }) => x.code === `${dept}/${short}`);
    const exact = /^\S+$/.test(q) ? (await find({ zkratka: q.toUpperCase() })).filter((x: { code: string }) => x.code.endsWith(`/${q.toUpperCase()}`)) : [];
    return exact.length ? exact : find({ nazev: `%${q}%` });
  }
  syllabus(code: string, year: string): Promise<Raw> {
    const [katedra, zkratka] = code.split("/") as [string, string];
    return this.db.cached(`sylabus:${code}:${year}`, 7 * 86400, () => this.read("predmety/getPredmetInfo", { katedra, zkratka, rok: year, lang: "cs" }, null));
  }
  /** Vazby všech předmětů mojí fakulty. Cachuje se jen výtah, celá odpověď má přes 3 MB. */
  async facultyLinks(year: string): Promise<{ faculty: string; subjects: SubjectLinks[] }> {
    const faculty = await this.db.cached("fakulta", 30 * 86400, async () => {
      const d = await this.read("help/getStagUserListForActualUserV2", {});
      return String((d.stagUserInfo ?? []).find((u: Raw) => u.role === "ST")?.fakulta ?? "");
    });
    if (!faculty) throw new UserError("STAG neuvádí fakultu.");
    const subjects = await this.db.cached(`vazby:${faculty}:${year}`, 7 * 86400, async () => {
      const d = await this.read("predmety/getPredmetyByFakultaFullInfo", { fakulta: faculty, rok: year, lang: "cs" }, null);
      const list = Object.values(d).find(Array.isArray) as Raw[] | undefined;
      if (!list?.length) throw new UserError("STAG nevrátil předměty fakulty.");
      return list.map((x): SubjectLinks => ({
        code: `${x.katedra}/${x.zkratka}`, name: x.nazev, semesters: [x.vyukaZS === "A" && "ZS", x.vyukaLS === "A" && "LS"].filter(Boolean).join("+"),
        requires: codes(x.podminujiciPredmety), assumes: unwrap(x.predpoklady) ?? "",
      }));
    });
    return { faculty, subjects };
  }

  /** SKUTEČNÝ ZÁPIS. Přesně jeden požadavek: bez keep-alive, bez přesměrování a bez opakování. */
  async write(action: "register" | "unregister", termId: number): Promise<string> {
    const service = action === "register" ? "zapisStudentaNaTermin" : "odhlasStudentaZTerminu";
    const q = new URLSearchParams({ ...(await this.me()), termIdno: String(termId), lang: "cs" });
    const headers = { authorization: this.auth() };
    return new Promise((resolve, reject) => {
      const req = https.get(`${this.base}/services/rest2/terminy/${service}?${q}`, { agent: false, headers, timeout: 45_000 }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (c) => { if (body.length < 2000) body += c; })
          .on("end", () => resolve(`HTTP ${res.statusCode}: ${body.trim().slice(0, 300)}`)).on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error("vypršel čas"))).on("error", reject);
    });
  }
}
