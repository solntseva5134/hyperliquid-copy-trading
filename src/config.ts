import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Network } from "./types.js";

export function settings(env: NodeJS.ProcessEnv = process.env) {
  const network = env.HL_NETWORK ?? "mainnet";
  if (network !== "mainnet" && network !== "testnet") throw new Error("HL_NETWORK");
  const data = env.DATA_DIR || "data";
  const keys = env.KEY_DIR || "keys";
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const file = join(data, network + ".sqlite");
  // A blank .env should work on a fresh machine, but never use a public
  // default key. The key volume must be backed up independently of the DB.
  let secret = env.APP_MASTER_KEY;
  if (!secret) {
    mkdirSync(keys, { recursive: true, mode: 0o700 });
    const path = join(keys, network + ".key");
    if (!existsSync(path)) {
      if (existsSync(file)) throw new Error("missing key volume");
      writeFileSync(path, randomBytes(32).toString("hex"), {flag: "wx", mode: 0o600});
    }
    secret = readFileSync(path, "utf8").trim();
  }
  if (!/^[\da-f]{64}$/i.test(secret)) throw new Error("APP_MASTER_KEY");
  return { network: network as Network, file, key: Buffer.from(secret, "hex"), port };
}
