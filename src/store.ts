import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount } from "viem/accounts";
import { ClientError, event, redact } from "./errors.js";
import type { Execution, Network, Signer, Store, Task, Wallet } from "./types.js";

// Bind ciphertext to both the network and wallet identity. Swapping two rows
// cannot make a task trade with a different account's secret.
export function seal(key: Buffer, value: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function unseal(key: Buffer, sealed: string, context: string): string {
  const data = Buffer.from(sealed, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
}

export interface WalletInput { name: string; address: string; privateKey?: string }

export class Ledger implements Store {
  private readonly db: DatabaseSync;
  readonly #key: Buffer;
  constructor(file: string, key: Buffer, private readonly network: Network) {
    this.#key = Buffer.from(key);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS vault (id INTEGER PRIMARY KEY CHECK(id=1), check_value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wallets (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, address TEXT UNIQUE NOT NULL,
          signer TEXT UNIQUE NOT NULL, sealed TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
          wallet TEXT PRIMARY KEY REFERENCES wallets(id) ON DELETE CASCADE, data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS executions (
          id INTEGER PRIMARY KEY, wallet TEXT NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS log_wallet ON executions(wallet, id DESC);
        CREATE TABLE IF NOT EXISTS nonces (signer TEXT PRIMARY KEY, value INTEGER NOT NULL);
      `);
      // Fail closed at startup if the wrong volume or master key is mounted.
      const check = this.db.prepare("SELECT check_value FROM vault WHERE id=1").get();
      if (!check) {
        this.db.prepare("INSERT INTO vault VALUES (1, ?)").run(seal(this.#key, "mirror/v1", network));
      } else if (unseal(this.#key, String(check.check_value), network) !== "mirror/v1") {
        throw new Error("vault mismatch");
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }
  close() {
    this.db.close();
    this.#key.fill(0);
  }
  private atomic(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try { fn(); this.db.exec("COMMIT"); }
    catch (err) { this.db.exec("ROLLBACK"); throw err; }
  }
  private aad(w: Wallet) {
    return [this.network, w.id, w.address, w.signer].join("/");
  }
  wallets(): Wallet[] {
    return this.db.prepare("SELECT id,name,address,signer FROM wallets ORDER BY rowid").all() as unknown as Wallet[];
  }
  wallet(id: string): Wallet {
    const row = this.db.prepare("SELECT id,name,address,signer FROM wallets WHERE id=?").get(id);
    if (!row) throw new ClientError("找不到钱包", 404);
    return row as unknown as Wallet;
  }
  signer(id: string): Signer {
    const w = this.wallet(id);
    const row = this.db.prepare("SELECT sealed FROM wallets WHERE id=?").get(id)!;
    return { address: w.address, privateKey: unseal(this.#key, String(row.sealed), this.aad(w)) };
  }
  private requireStopped(id: string) {
    const task = this.task(id);
    if (task && task.status !== "stopped") throw new ClientError("请先停止该钱包的任务", 409);
  }
  put(input: WalletInput, id?: string): Wallet {
    const previous = id ? this.wallet(id) : null;
    if (previous) this.requireStopped(previous.id);
    const address = input.address.toLowerCase();
    const changed = !!previous && previous.address !== address;
    const privateKey = input.privateKey
      ? "0x" + input.privateKey.replace(/^0x/i, "").toLowerCase()
      : previous && !changed ? this.signer(previous.id).privateKey : null;
    if (!privateKey || !/^0x[0-9a-f]{64}$/.test(privateKey)) throw new ClientError("请填写有效的签名私钥");
    let signer: string;
    try { signer = privateKeyToAccount(privateKey as `0x${string}`).address.toLowerCase(); }
    catch { throw new ClientError("签名私钥无效"); }
    const wallet = { id: id ?? randomUUID(), address, name: input.name, signer };
    const sealed = seal(this.#key, privateKey, this.aad(wallet));
    this.atomic(() => {
      const duplicate = this.db.prepare("SELECT id FROM wallets WHERE (address=? OR signer=?) AND id<>?")
        .get(address, signer, wallet.id);
      if (duplicate) throw new ClientError("主账户地址或签名钱包已在使用", 409);
      if (changed) {
        this.db.prepare("DELETE FROM tasks WHERE wallet=?").run(wallet.id);
        this.db.prepare("DELETE FROM executions WHERE wallet=?").run(wallet.id);
      }
      this.db.prepare(`INSERT INTO wallets(id,name,address,signer,sealed) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,address=excluded.address,
        signer=excluded.signer,sealed=excluded.sealed`).run(wallet.id, wallet.name, address, signer, sealed);
    });
    return wallet;
  }
  delete(id: string) {
    this.wallet(id);
    this.requireStopped(id);
    this.db.prepare("DELETE FROM wallets WHERE id=?").run(id);
  }
  // Nonces survive key rotation, wallet deletion and restarts.
  nonce(signerAddress: string): number {
    const row = this.db.prepare(`INSERT INTO nonces(signer,value) VALUES(?,?)
      ON CONFLICT(signer) DO UPDATE SET value=max(nonces.value+1,excluded.value)
      RETURNING value`).get(signerAddress.toLowerCase(), Date.now());
    return Number(row!.value);
  }
  tasks(): Task[] {
    return this.db.prepare("SELECT data FROM tasks").all().map(row => JSON.parse(String(row.data)));
  }
  task(id: string): Task | null {
    const row = this.db.prepare("SELECT data FROM tasks WHERE wallet=?").get(id);
    return row ? JSON.parse(String(row.data)) : null;
  }
  save(task: Task) {
    this.db.prepare(`INSERT INTO tasks(wallet,data) VALUES(?,?)
      ON CONFLICT(wallet) DO UPDATE SET data=excluded.data`).run(task.walletId, JSON.stringify(task));
  }
  log(entry: Execution) {
    const safe = { ...entry, reason: redact(entry.reason) };
    this.db.prepare("INSERT INTO executions(wallet,data) VALUES(?,?)").run(entry.walletId, JSON.stringify(safe));
    event("execution", safe);
  }
  logs(id: string, page: number, limit: number): {items: Execution[]; total: number} {
    const rows = this.db.prepare("SELECT data FROM executions WHERE wallet=? ORDER BY id DESC LIMIT ? OFFSET ?")
      .all(id, limit, (page - 1) * limit);
    const total = Number(this.db.prepare("SELECT count(*) AS total FROM executions WHERE wallet=?").get(id)!.total);
    return { items: rows.map(r => JSON.parse(String(r.data))), total };
  }
}
