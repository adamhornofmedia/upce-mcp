// Zabalí lokální režim do jednoho souboru release/upce-mcp.mjs, včetně licencí použitých knihoven.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

const out = "release/upce-mcp.mjs";
const r = await build({
  entryPoints: ["src/local.ts"], outfile: out, bundle: true, platform: "node", target: "node24", format: "esm", metafile: true, legalComments: "none",
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
const used = new Set(Object.keys(r.metafile.outputs[out].inputs).map((p) => p.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]).filter(Boolean));
const notes = [...used].sort().map((d) => {
  const p = JSON.parse(readFileSync(`${d}/package.json`, "utf8")), f = readdirSync(d).find((x) => /^licen[cs]e/i.test(x));
  if (!f) console.warn(`POZOR: ${p.name} nemá soubor s licencí (${p.license})`);
  return `${p.name} ${p.version} (${p.license})\n${f ? readFileSync(`${d}/${f}`, "utf8").trim() : ""}`;
});
const all = [`upce-mcp\n${readFileSync("LICENSE", "utf8").trim()}`, ...notes].join("\n\n----\n\n").replaceAll("*/", "* /");
writeFileSync(out, `${readFileSync(out, "utf8")}\n/*\n${all}\n*/\n`);
console.log(`${out}: ${used.size} knihoven`);
