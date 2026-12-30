// Create a portable, JS-only package. No dependencies, secrets, or databases
// from the build machine are copied into the service image.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";

const out = "release/app";
rmSync(out,{ recursive:true, force:true });
mkdirSync(out,{recursive:true});
const opts = {
  bundle: true, platform: "node", format: "esm", target: "node22.13",
  banner: {js:'import { createRequire as __nodeRequire } from "node:module"; const require = __nodeRequire(import.meta.url);'},
  define: {"process.env.NODE_ENV": '"production"'},
  minifyWhitespace: true, legalComments: "eof"
};
await build({...opts, entryPoints:["src/server.ts"], outfile:out+"/server.mjs"});
const tests = readdirSync("tests").filter(n=>n.endsWith(".test.ts")).sort();
await build({...opts, stdin:{ contents: tests.map(n=>'import "./tests/'+n+'";').join("\n"),
    resolveDir: process.cwd(), loader:"ts" }, outfile:out+"/test.mjs"});
cpSync("dist/web",out+"/web",{recursive:true});
const licenses = new Set();
for (const [dir, info] of Object.entries(JSON.parse(readFileSync("package-lock.json")).packages)) {
  if (!dir || info.dev || dir === "node_modules/typescript") continue;
  for (const file of readdirSync(dir).filter(n=>/^licen[cs]e|notice/i.test(n))) {
    licenses.add(dir.split("node_modules/").at(-1)+" "+info.version+"\n"+readFileSync(dir+"/"+file,"utf8"));
  }
}
writeFileSync(out+"/NOTICE.txt",[...licenses].join("\n\n"));
execFileSync(process.execPath, ["scripts/fingerprint.mjs","--write"],{stdio:"inherit"});
