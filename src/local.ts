import { chmodSync, mkdirSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { hostHeaderValidation } from "@modelcontextprotocol/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Db } from "./db.js";
import { Exams } from "./exams.js";
import { Login } from "./login.js";
import { Moodle } from "./moodle.js";
import { Stag } from "./stag.js";
import { Tokens } from "./tokens.js";
import { createServer } from "./tools.js";

// Lokální režim: MCP klient si proces spustí sám a mluví s ním přes stdio. Na stdout proto nesmí jít nic jiného.
const env = process.env;
const dataDir = env.DATA_DIR || join(homedir(), ".upce-mcp");
const stagUrl = env.STAG_URL || "https://stag-ws.upce.cz/ws", moodleUrl = env.MOODLE_URL || "https://moodle.upce.cz";
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
if (!env.DATA_DIR) chmodSync(dataDir, 0o700);

const db = new Db(join(dataDir, "upce.db"));
const tokens = new Tokens(join(dataDir, "tokens.json"), env);
const stag = new Stag(stagUrl, tokens, db), moodle = new Moodle(moodleUrl, tokens, db);
const exams = new Exams(stag, db);

// Přihlašovací stránka je dostupná jen z tohoto počítače, na volném portu, který přidělí systém.
const hostOk = hostHeaderValidation(["127.0.0.1"]);
let login: Login;
const http = createHttp(async (req, res) => {
  try {
    if (!hostOk(req, res)) return;
    if (!await login.handle(req, res)) res.writeHead(404).end();
  } catch (e) {
    console.error("http:", e instanceof Error ? e.message : "chyba");
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
await new Promise<void>((ok, fail) => { http.once("error", fail); http.listen(0, "127.0.0.1", ok); });
http.unref(); // po odpojení klienta proces skončí
login = new Login({ publicUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, stag: stagUrl, moodle: moodleUrl }, tokens, stag, moodle, db);

serveStdio(() => createServer({ stag, moodle, exams, login, db, tokens }), { onerror: (e) => console.error("mcp:", e.message) });
