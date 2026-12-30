// One manifest covers source AND output. On any change, including additions,
// Docker rebuilds from the lockfile rather than using a stale packaged server.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function files(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).filter(s => !s.startsWith(".") && s !== "node_modules" && s !== "dist")
    .flatMap(s => files(join(path,s)));
}

const inputs = ["src", "web", "scripts", "tests", "package.json", "package-lock.json",
  "tsconfig.json", "tsconfig.server.json", "release/app"];
const manifest = "release/manifest.sha256";
try {
  const content = inputs.flatMap(files).sort().map(path =>
    createHash("sha256").update(readFileSync(path)).digest("hex") + "  " + path + "\n").join("");
  if (process.argv[2] === "--write") writeFileSync(manifest, content);
  else if (content !== readFileSync(manifest, "utf8")) throw new Error("changed");
  console.log("Mirror: verified source and build fingerprints");
} catch {
  console.error("Mirror: source or release changed; rebuild required");
  process.exitCode = 1;
}
