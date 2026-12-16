import { DatabaseSync } from "node:sqlite";

export class Db {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS zapisy (
        id INTEGER PRIMARY KEY, cas TEXT NOT NULL, akce TEXT NOT NULL, termin_id INTEGER NOT NULL,
        predmet TEXT NOT NULL, termin TEXT NOT NULL, vysledek TEXT NOT NULL);
    `);
  }
  ping(): void { this.db.prepare("SELECT 1").get(); }

  async cached<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
    const now = Math.floor(Date.now() / 1000);
    const row = this.db.prepare("SELECT value FROM cache WHERE key = ? AND expires > ?").get(key, now);
    if (row) return JSON.parse(String(row.value)) as T;
    const value = await load();
    this.db.prepare("INSERT OR REPLACE INTO cache VALUES (?, ?, ?)").run(key, JSON.stringify(value), now + ttlSec);
    this.db.prepare("DELETE FROM cache WHERE expires <= ?").run(now);
    return value;
  }
  clearCache(): void { this.db.exec("DELETE FROM cache"); }

  get(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return r ? String(r.value) : null;
  }
  set(key: string, value: string): void { this.db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(key, value); }

  logStart(cas: string, akce: string, terminId: number, predmet: string, termin: string): number {
    const r = this.db.prepare("INSERT INTO zapisy (cas, akce, termin_id, predmet, termin, vysledek) VALUES (?, ?, ?, ?, ?, 'odesílám')")
      .run(cas, akce, terminId, predmet, termin);
    return Number(r.lastInsertRowid);
  }
  logFinish(id: number, vysledek: string): void { this.db.prepare("UPDATE zapisy SET vysledek = ? WHERE id = ?").run(vysledek, id); }
  log(limit: number): Record<string, unknown>[] {
    return this.db.prepare("SELECT cas, akce, predmet, termin, vysledek FROM zapisy ORDER BY id DESC LIMIT ?").all(limit);
  }
}
