import { once } from "node:events";
import { settings } from "./config.js";
import { Ledger } from "./store.js";
import { Engine } from "./engine.js";
import { Hyperliquid } from "./exchange.js";
import { makeServer } from "./http.js";
import { event } from "./errors.js";

async function main() {
  process.umask(0o077);
  const { network, file, key, port } = settings();
  const db = new Ledger(file, key, network);
  key.fill(0);
  const exchange = new Hyperliquid(network, addr => db.nonce(addr));
  const engine = new Engine(db,exchange);
  const server = makeServer(network, db, engine, exchange);
  const host = process.env.CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1";
  server.listen(port,host);
  await once(server,"listening");
  event("listening", {network,port});
  engine.start();

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    event("stopping");
    const drained = new Promise<void>(resolve => server.close(() => resolve()));
    await engine.shutdown();
    await drained;
    exchange.close();
    db.close();
    event("stopped");
    process.exit(0);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// SDK exception objects can carry request bodies. Never dump them to stderr.
function fatal(phase: string): never {
  event("fatal", {phase, hint:"检查网络配置、端口冲突、数据库独占锁及密钥挂载"});
  process.exit(1);
}
process.on("uncaughtException", () => fatal("runtime"));
process.on("unhandledRejection", () => fatal("async"));
main().catch(() => fatal("startup"));
