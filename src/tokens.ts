import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";

export type Service = "stag" | "moodle";
type Entry = { token: string; issued: string | null };

/** Počáteční tokeny jsou z .env. Po obnově v prohlížeči se ukládají do souboru ve volume (600) a mají přednost. */
export class Tokens {
  private data: Partial<Record<Service, Entry>> = {};
  private mtime = 0;
  constructor(private file: string, env: NodeJS.ProcessEnv) {
    if (env.STAG_TICKET) this.data.stag = { token: env.STAG_TICKET, issued: env.STAG_TICKET_ISSUED || null };
    if (env.MOODLE_TOKEN) this.data.moodle = { token: env.MOODLE_TOKEN, issued: null };
    this.reload();
  }
  /** Přihlášení mohl mezitím obnovit jiný proces (víc otevřených klientů v lokálním režimu). */
  private reload(): void {
    const m = statSync(this.file, { throwIfNoEntry: false })?.mtimeMs;
    if (!m || m === this.mtime) return;
    Object.assign(this.data, JSON.parse(readFileSync(this.file, "utf8")));
    this.mtime = m;
  }
  get(s: Service): string | null { this.reload(); return this.data[s]?.token ?? null; }
  issued(s: Service): string | null { this.reload(); return this.data[s]?.issued ?? null; }
  set(s: Service, token: string, issued: string): void {
    this.data[s] = { token, issued };
    const saved: Partial<Record<Service, Entry>> = statSync(this.file, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
    saved[s] = this.data[s];
    writeFileSync(`${this.file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/** Přihlášení chybí nebo vypršelo. */
export class AuthError extends Error {
  constructor(public service: Service) { super(`Přihlášení do ${service === "stag" ? "STAGu" : "Moodlu"} chybí nebo vypršelo.`); }
}
/** Srozumitelná chyba určená uživateli. */
export class UserError extends Error {}
