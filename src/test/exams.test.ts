import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Db } from "../db.js";
import { type Action, Exams, type ExamSource } from "../exams.js";
import { parseMoodleLink } from "../login.js";
import { fileUrl, Moodle, text } from "../moodle.js";
import { codes, type Lesson, type Term } from "../stag.js";
import { unconfirmed } from "../tools.js";
import { addDays, fromStag, fromUnix, human, monday, today, toStag } from "../time.js";

const day = addDays(today(), 10);
const term = (o: Partial<Term> = {}): Term => ({
  id: 1, subject: "KAT/MAT1", type: "Zkouška", start: `${day}T09:30`, end: `${day}T10:30`, room: "A1", examiner: "X", taken: 5, limit: 30,
  groupTaken: null, groupLimit: null, signOffBy: null, signUpBy: null, signUpFrom: null, registered: false, canChange: true, reason: null, note: null, retake: false, ...o,
});
class Fake implements ExamSource {
  writes: [Action, number][] = []; sched: Lesson[] = []; effect = true; fail = false; down = false;
  constructor(public list: Term[]) {}
  async terms() { if (this.down) throw new Error("down"); return structuredClone(this.list); }
  async scheduledExams() { return this.sched; }
  async write(a: Action, id: number) {
    this.writes.push([a, id]);
    if (this.effect) this.list.find((t) => t.id === id)!.registered = a === "register";
    if (this.fail) { throw new Error("ECONNRESET"); }
    return "HTTP 200: OK";
  }
}
const setup = (list: Term[]) => { const s = new Fake(list), db = new Db(":memory:"); let now = 1e12; return { s, db, e: new Exams(s, db, () => now), tick: (ms: number) => { now += ms; } }; };
const idOf = (p: string) => p.match(/confirmation_id: (\S+)/)![1]!;

test("náhled nic nezapíše, potvrzení zapíše jednou a ověří stav", async () => {
  const { s, e, db } = setup([term()]);
  const id = idOf(await e.preview("register", 1));
  assert.equal(s.writes.length, 0);
  assert.match(await e.confirm("register", 1, id), /^HOTOVO/);
  await assert.rejects(e.confirm("register", 1, id), /neplatí/);
  assert.equal(s.writes.length, 1);
  assert.equal(db.log(5)[0]!.vysledek, "OK, ověřeno");
});
test("souběžné potvrzení stejným ID zapíše jen jednou", async () => {
  const { s, e } = setup([term()]);
  const id = idOf(await e.preview("register", 1));
  const r = await Promise.allSettled([e.confirm("register", 1, id), e.confirm("register", 1, id)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(s.writes.length, 1);
});
test("dva náhledy téhož předmětu: druhý zápis se zastaví", async () => {
  const { s, e } = setup([term(), term({ id: 2 })]);
  const a = idOf(await e.preview("register", 1)), b = idOf(await e.preview("register", 2));
  const r = await Promise.allSettled([e.confirm("register", 1, a), e.confirm("register", 2, b)]);
  assert.equal(r[1]!.status, "rejected");
  assert.equal(s.writes.length, 1);
});
test("ID vyprší po 5 minutách a platí jen pro svou akci a termín", async () => {
  const { s, e, tick } = setup([term(), term({ id: 2, subject: "KAT/X" })]);
  let id = idOf(await e.preview("register", 1)); tick(5 * 60_000);
  await assert.rejects(e.confirm("register", 1, id), /vypršelo/);
  id = idOf(await e.preview("register", 1)); await assert.rejects(e.confirm("register", 2, id), /jiné akci/);
  id = idOf(await e.preview("register", 1)); await assert.rejects(e.confirm("unregister", 1, id), /jiné akci/);
  assert.equal(s.writes.length, 0);
});
test("plný termín, jiný termín, rozvrh i zákaz STAGu zápis zastaví", async () => {
  await assert.rejects(setup([term({ taken: 30 })]).e.preview("register", 1), /plný/);
  await assert.rejects(setup([term({ groupTaken: 5, groupLimit: 5 })]).e.preview("register", 1), /plný/);
  await assert.rejects(setup([term(), term({ id: 2, registered: true })]).e.preview("register", 1), /jiný termín/);
  await assert.rejects(setup([term({ canChange: false, reason: "Nemá zápočet" })]).e.preview("register", 1), /Nemá zápočet/);
  await assert.rejects(setup([term()]).e.preview("register", 99), /nenabízí/);
  const x = setup([term()]); x.s.sched = [{ subject: "KAT/MAT1", type: "Zkouška", start: `${day}T08:00` } as Lesson];
  await assert.rejects(x.e.preview("register", 1), /V rozvrhu/);
});
test("zápočet nebrání přihlášení na zkoušku téhož předmětu", async () => {
  assert.match(await setup([term(), term({ id: 2, type: "Zápočet před zkouškou", registered: true })]).e.preview("register", 1), /^NÁHLED/);
});
test("zaplnění nebo změna po náhledu zápis zastaví", async () => {
  const { s, e } = setup([term()]);
  let id = idOf(await e.preview("register", 1)); s.list[0]!.taken = 30;
  await assert.rejects(e.confirm("register", 1, id), /plný/);
  s.list[0]!.taken = 5; id = idOf(await e.preview("register", 1)); s.list[0]!.room = "jinde";
  await assert.rejects(e.confirm("register", 1, id), /změnil/);
  assert.equal(s.writes.length, 0);
});
test("výsledek se řídí skutečným stavem, ne odpovědí", async () => {
  const a = setup([term()]); a.s.effect = false;
  assert.match(await a.e.confirm("register", 1, idOf(await a.e.preview("register", 1))), /^NEPROVEDENO/);
  const b = setup([term()]); b.s.fail = true;
  assert.match(await b.e.confirm("register", 1, idOf(await b.e.preview("register", 1))), /^HOTOVO/);
  assert.equal(b.s.writes.length, 1);
  const c = setup([term()]); const w = c.s.write.bind(c.s); c.s.write = async (x, y) => { const r = await w(x, y); c.s.down = true; return r; };
  assert.match(await c.e.confirm("register", 1, idOf(await c.e.preview("register", 1))), /^NEOVĚŘENO/);
  assert.equal(c.db.log(1)[0]!.vysledek, "NEOVĚŘENO");
});
test("odhlášení", async () => {
  const { s, e } = setup([term({ registered: true })]);
  assert.match(await e.confirm("unregister", 1, idOf(await e.preview("unregister", 1))), /jsi odhlášený/);
  assert.deepEqual(s.writes, [["unregister", 1]]);
  await assert.rejects(e.preview("unregister", 1), /nejsi přihlášený/);
});
test("časy a texty", () => {
  assert.equal(fromStag({ value: "17.12.2026" }, "09:30:00"), "2026-12-17T09:30");
  assert.equal(fromStag({ value: "16.12.2026 22:45" }), "2026-12-16T22:45");
  assert.equal(fromStag(null), null);
  assert.equal(fromUnix(1797328800), "2026-12-15T11:00"); // CET
  assert.equal(fromUnix(Date.UTC(2026, 6, 1, 10) / 1000), "2026-07-01T12:00"); // CEST
  assert.equal(monday("2026-12-20"), "2026-12-14");
  assert.equal(toStag("2026-12-07"), "7.12.2026");
  assert.equal(human("2026-12-17T09:30"), "čt 17. 12. 2026 09:30");
  assert.equal(text("<p>0&ndash;8</p><script>x</script>"), "0–8");
  assert.equal(fileUrl("https://m/webservice/pluginfile.php/1/a.pdf?forcedownload=1"), "https://m/pluginfile.php/1/a.pdf");
});
test("odkaz z Moodlu se ověřuje proti passportu", () => {
  const link = "moodlemobile://token=" + Buffer.from(createHash("md5").update("https://mp1").digest("hex") + ":::tok:::priv").toString("base64");
  assert.equal(parseMoodleLink(link, "https://m", "p1"), "tok");
  assert.throws(() => parseMoodleLink(link, "https://m", "p2"), /jiného pokusu/);
});
test("krátký test mimo moji výuku je nepotvrzený", () => {
  const l = [{ subject: "KAT/ALG", start: "2026-12-17T13:00", end: "2026-12-17T15:00", cancelled: false } as Lesson];
  const q = (start: string | null, due: string, subject = "KAT/ALG") => unconfirmed({ start, due, subject }, l);
  assert.equal(q("2026-12-15T10:00", "2026-12-15T11:00"), true);
  assert.equal(q("2026-12-17T13:00", "2026-12-17T14:00"), false);
  assert.equal(q("2026-12-17T15:00", "2026-12-17T16:00"), true); // jen navazuje
  assert.equal(q("2026-12-17T13:00", "2026-12-17T14:00", "KAT/WIN"), true);
  assert.equal(q(null, "2026-12-15T23:59"), false); // běžný deadline platí pro všechny
});
test("události kalendáře se párují přes cmid", async () => {
  const m = new Moodle("https://m", { get: () => "t" } as never, new Db(":memory:"));
  const course = { fullname: "KAT/X - X", shortname: "KAT/X (ZS) " }, t = 1797328800;
  m.call = async (fn: string) => fn.includes("calendar") ? { events: [
    { name: "q", modulename: "quiz", eventtype: "close", instance: 900, timesort: t, course }, { name: "a", modulename: "assign", eventtype: "due", instance: 901, timesort: t, course }] }
    : fn.includes("quiz") ? { quizzes: [{ id: 1, coursemodule: 900, timeopen: t - 3600 }] } : { courses: [{ fullname: "X", assignments: [{ id: 2, cmid: 901 }] }] };
  const [q, a] = await m.deadlines(0, 1);
  assert.deepEqual([q!.start, q!.due, q!.subject, q!.assignmentId], ["2026-12-15T10:00", "2026-12-15T11:00", "KAT/X", null]);
  assert.deepEqual([a!.start, a!.assignmentId], [null, 2]);
});
test("seznam kódů předmětů", () => {
  assert.deepEqual(codes("KAT/PR1, KAT/PR2"), ["KAT/PR1", "KAT/PR2"]);
  assert.deepEqual(codes(null), []);
});
