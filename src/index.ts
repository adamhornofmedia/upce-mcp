import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttp } from "node:http";
import { join } from "node:path";
import { hostHeaderValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Db } from "./db.js";
import { Exams } from "./exams.js";
import { Login } from "./login.js";
import { Moodle } from "./moodle.js";
import { Stag } from "./stag.js";
import { Tokens } from "./tokens.js";
import { createServer } from "./tools.js";

const env = process.env;
const secret = env.MCP_AUTH_TOKEN ?? "";
if (secret.length < 32) { console.error("MCP_AUTH_TOKEN chybí nebo má méně než 32 znaků."); process.exit(1); }
const port = Number(env.PORT || 3020), dataDir = env.DATA_DIR || "./data";
const publicUrl = (env.PUBLIC_URL || `http://127.0.0.1:${port}`).replace(/\/$/, "");
const stagUrl = env.STAG_URL || "https://stag-ws.upce.cz/ws", moodleUrl = env.MOODLE_URL || "https://moodle.upce.cz";

const db = new Db(join(dataDir, "upce.db"));
const tokens = new Tokens(join(dataDir, "tokens.json"), env);
const stag = new Stag(stagUrl, tokens, db), moodle = new Moodle(moodleUrl, tokens, db);
const login = new Login({ publicUrl, stag: stagUrl, moodle: moodleUrl }, tokens, stag, moodle, db);
const exams = new Exams(stag, db); // jedna instance: drží čekající potvrzení mezi požadavky

const mcp = toNodeHandler(createMcpHandler(() => createServer({ stag, moodle, exams, login, db, tokens }), { onerror: (e) => console.error("mcp:", e.message) }));
const hostOk = hostHeaderValidation([new URL(publicUrl).hostname, "127.0.0.1", "localhost"]);
const digest = (s: string) => createHash("sha256").update(s).digest();
const expected = digest(`Bearer ${secret}`);

const http = createHttp(async (req, res) => {
  try {
    if (!hostOk(req, res)) return;
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/healthz") { db.ping(); res.writeHead(200, { "content-type": "text/plain" }).end("ok"); return; }
    if (await login.handle(req, res)) return;
    if (path !== "/mcp") { res.writeHead(404).end(); return; }
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      res.writeHead(401, { "www-authenticate": "Bearer", "content-type": "text/plain" }).end("Unauthorized"); return;
    }
    await mcp(req, res);
  } catch (e) {
    console.error("http:", e instanceof Error ? e.message : "chyba");
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
http.listen(port, "127.0.0.1", () => console.log(`upce-mcp běží na 127.0.0.1:${port}`));
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { http.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
