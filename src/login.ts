import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Db } from "./db.js";
import type { Moodle } from "./moodle.js";
import type { Stag } from "./stag.js";
import { today } from "./time.js";
import { AuthError, type Tokens } from "./tokens.js";

interface Session { expires: number; passport: string }
const PREFIX = "/prihlaseni/";
const TTL = 15 * 60_000;

/** Obnova přihlášení v prohlížeči. Adresa obsahuje náhodný kód s platností 15 minut, vydá ho jen MCP tool. */
export class Login {
  private sessions = new Map<string, Session>();
  constructor(private cfg: { publicUrl: string; stag: string; moodle: string }, private tokens: Tokens, private stag: Stag, private moodle: Moodle, private db: Db) {}

  link(): string {
    for (const [k, s] of this.sessions) if (s.expires <= Date.now()) this.sessions.delete(k);
    const id = randomBytes(24).toString("base64url");
    this.sessions.set(id, { expires: Date.now() + TTL, passport: randomBytes(12).toString("hex") });
    return `${this.cfg.publicUrl}${PREFIX}${id}`;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://x");
    if (!url.pathname.startsWith(PREFIX)) return false;
    const [id = "", step = ""] = url.pathname.slice(PREFIX.length).split("/");
    const s = this.sessions.get(id);
    if (!s || s.expires <= Date.now()) { this.page(res, 404, "<p>Odkaz neplatí nebo vypršel. Řekni si MCP o nový.</p>"); return true; }
    const home = `${PREFIX}${id}`;
    try {
      if (req.method === "GET" && step === "") this.home(res, id, s);
      else if (req.method === "GET" && step === "stag") {
        const t = url.searchParams.get("stagUserTicket") ?? "";
        if (!t || t === "anonymous") throw new Error("STAG nevrátil přihlášení.");
        const me = await this.stag.whoami(t), old = this.db.get("stag_identity");
        if (old && JSON.parse(old).osCislo !== me.osCislo) throw new Error("Přihlásil se jiný student, než pro kterého server běží.");
        this.tokens.set("stag", t, today());
        this.db.set("stag_identity", JSON.stringify(me));
        // přesměrování odstraní ticket z adresního řádku
        res.writeHead(303, { location: `${home}?ok=stag`, "referrer-policy": "no-referrer", "cache-control": "no-store" }).end();
      } else if (req.method === "POST" && step === "moodle") {
        const form = new URLSearchParams(await body(req));
        const token = parseMoodleLink(form.get("odkaz") ?? "", this.cfg.moodle, s.passport);
        const uid = await this.moodle.whoami(token), old = this.db.get("moodle_userid");
        if (old && Number(old) !== uid) throw new Error("Přihlásil se jiný uživatel Moodlu, než pro kterého server běží.");
        this.tokens.set("moodle", token, today());
        this.db.set("moodle_userid", String(uid));
        res.writeHead(303, { location: `${home}?ok=moodle`, "cache-control": "no-store" }).end();
      } else this.page(res, 404, "<p>Nenalezeno.</p>");
    } catch (e) {
      const msg = e instanceof AuthError ? "Přihlášení nebylo přijato." : e instanceof Error ? e.message : "Neznámá chyba.";
      this.page(res, 400, `<p class="e">${esc(msg)}</p><p><a href="${home}">Zkusit znovu</a></p>`);
    }
    return true;
  }

  private home(res: ServerResponse, id: string, s: Session): void {
    const stag = `${this.cfg.stag}/login?${new URLSearchParams({ originalURL: `${this.cfg.publicUrl}${PREFIX}${id}/stag`, longTicket: "1", onlyMainLoginMethod: "1" })}`;
    const moodle = `${this.cfg.moodle}/admin/tool/mobile/launch.php?${new URLSearchParams({ service: "moodle_mobile_app", passport: s.passport, urlscheme: "moodlemobile", confirmed: "1" })}`;
    const state = (x: "stag" | "moodle") => this.tokens.get(x) ? `uloženo${this.tokens.issued(x) ? ` ${this.tokens.issued(x)}` : ""}` : "chybí";
    this.page(res, 200, `
      <h2>STAG <small>${esc(state("stag"))}</small></h2>
      <p><a class="b" href="${esc(stag)}">Přihlásit do STAGu</a></p>
      <h2>Moodle <small>${esc(state("moodle"))}</small></h2>
      <ol><li><a href="${esc(moodle)}" target="_blank" rel="noreferrer">Otevřít přihlášení do Moodlu</a></li>
      <li>Na poslední stránce zkopíruj adresu odkazu „Klikněte sem, pokud se aplikace automaticky neotevře“.</li><li>Vlož ji sem:</li></ol>
      <form method="post" action="${PREFIX}${id}/moodle"><input type="password" name="odkaz" aria-label="Odkaz moodlemobile" placeholder="moodlemobile://token=…" autocomplete="off" required><button>Uložit</button></form>`);
  }

  private page(res: ServerResponse, status: number, html: string): void {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
      // bez form-action: Chrome ho uplatňuje i na přesměrování po odeslání formuláře
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    }).end(`<!doctype html><html lang="cs"><meta name="viewport" content="width=device-width"><title>UPCE MCP – přihlášení</title>
<style>body{font:17px/1.5 system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}small{color:#666;font-weight:400}.b,button{background:#b5121b;color:#fff;padding:.6rem 1rem;border:0;border-radius:6px;font:inherit;text-decoration:none}input{width:100%;box-sizing:border-box;padding:.6rem;margin-bottom:.7rem;font:inherit}.e{color:#b5121b}</style>
<h1>Přihlášení pro UPCE MCP</h1>${html}</html>`);
  }
}

export function parseMoodleLink(link: string, base: string, passport: string): string {
  const m = link.match(/token=([\w+/=%-]+)/);
  if (!m) throw new Error("V odkazu chybí token=…");
  const [sig, token] = Buffer.from(decodeURIComponent(m[1]!), "base64").toString().split(":::");
  if (sig !== createHash("md5").update(base + passport).digest("hex") || !token) throw new Error("Odkaz je z jiného pokusu o přihlášení.");
  return token;
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
async function body(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const c of req) { s += c; if (s.length > 10_000) throw new Error("Příliš dlouhý vstup."); }
  return s;
}
