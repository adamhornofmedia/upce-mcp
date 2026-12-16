import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Tokens } from "../tokens.js";

// LOCAL_ENTRY umožní stejným testem ověřit i soubor pro release.
const entry = process.env.LOCAL_ENTRY ?? join(import.meta.dirname, "..", "local.js");
const status = (url: string, host?: string) => new Promise<number>((ok, fail) =>
  request(url, host ? { headers: { host } } : {}, (r) => { r.resume(); ok(r.statusCode!); }).on("error", fail).end());

test("lokální režim: tooly přes stdio, přihlašovací stránka jen pro 127.0.0.1", async () => {
  const home = mkdtempSync(join(tmpdir(), "upce-"));
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [entry], stderr: "ignore",
      env: { HOME: home, USERPROFILE: home, STAG_URL: "http://127.0.0.1:9", MOODLE_URL: "http://127.0.0.1:9" },
    }));
    assert.equal((await client.listTools()).tools.length, 15);
    const said = async (name: string) => JSON.stringify((await client.callTool({ name, arguments: {} })).content);
    const url = (await said("login_link")).match(/http:\/\/127\.0\.0\.1:\d+\/prihlaseni\/[\w-]+/)![0];
    assert.equal(await status(url), 200);
    assert.equal(await status(url, "utocnik.example"), 403);
    assert.equal(await status(new URL("/mcp", url).href), 404);
    assert.match(await said("moodle_courses"), /Přihlášení do Moodlu chybí.*127\.0\.0\.1/);
    if (process.platform !== "win32") assert.equal(statSync(join(home, ".upce-mcp")).mode & 0o777, 0o700);
  } finally { await client.close(); rmSync(home, { recursive: true, force: true }); }
});

test("přihlášení obnovené jiným procesem se načte", () => {
  const dir = mkdtempSync(join(tmpdir(), "upce-")), f = join(dir, "tokens.json");
  try {
    const a = new Tokens(f, {}), b = new Tokens(f, {});
    assert.equal(b.get("stag"), null);
    a.set("stag", "T1", "2026-01-01");
    assert.equal(b.get("stag"), "T1");
    b.set("moodle", "M1", "2026-01-02");
    assert.deepEqual([a.get("stag"), a.get("moodle"), a.issued("moodle")], ["T1", "M1", "2026-01-02"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
