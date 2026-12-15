// Všechny časy držíme jako lokální pražský řetězec "YYYY-MM-DDTHH:MM" (řadí se abecedně).
const fmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export const fromUnix = (sec: number): string => fmt.format(new Date(sec * 1000)).replace(" ", "T");
export const nowLocal = (): string => fromUnix(Date.now() / 1000);
export const today = (): string => nowLocal().slice(0, 10);

/** STAG: "5.1.2026" nebo "4.1.2026 22:45"; čas lze doplnit zvlášť ("09:30:00"). */
export function fromStag(value: unknown, time?: unknown): string | null {
  const v = unwrap(value);
  const m = v?.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const t = unwrap(time)?.match(/^(\d{1,2}):(\d{2})/);
  const p = (s: string) => s.padStart(2, "0");
  const h = t?.[1] ?? m[4], min = t?.[2] ?? m[5];
  return `${m[3]}-${p(m[2]!)}-${p(m[1]!)}` + (h && min ? `T${p(h)}:${min}` : "");
}

export function unwrap(v: unknown): string | null {
  if (v && typeof v === "object" && "value" in v) v = (v as { value: unknown }).value;
  return v === null || v === undefined || v === "" || v === "null" ? null : String(v);
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const dow = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
export const monday = (date: string): string => addDays(date, -((dow(date) + 6) % 7));
export const toStag = (date: string): string => date.split("-").reverse().map(Number).join(".");

const DAYS = ["ne", "po", "út", "st", "čt", "pá", "so"];
/** "po 5. 1. 2026 09:30" */
export function human(local: string | null): string {
  if (!local) return "neuvedeno";
  const [date, time] = local.split("T") as [string, string?];
  const [y, m, d] = date.split("-").map(Number);
  return `${DAYS[dow(date)]} ${d}. ${m}. ${y}${time ? ` ${time}` : ""}`;
}
