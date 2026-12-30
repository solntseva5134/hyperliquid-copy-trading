import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { seal } from "../src/store.js";

test("AC-20 每次存储随机化且不含密钥明文", () => {
  const key = randomBytes(32), value = randomBytes(32).toString("hex");
  const a = seal(key,value,"test");
  assert.equal(a.includes(value), false);
  assert.notEqual(a,seal(key,value,"test"));
});

import { Ledger } from "../src/store.js";
import { settings } from "../src/config.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Execution, Task } from "../src/types.js";
import { DatabaseSync } from "node:sqlite";

test("AC-14/20 跨进程持久化、错误主密钥拒绝、执行日志脱敏、单签名人 nonce 单调", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const env = {DATA_DIR: join(dir,"db"), KEY_DIR: join(dir,"vault")};
  const {file,key,network} = settings(env);
  assert.equal(statSync(join(env.KEY_DIR,"mainnet.key")).mode & 0o777, 0o600);
  let db = new Ledger(file,key,network);
  const privateKey = randomBytes(32).toString("hex");
  const address = "0x" + "1".repeat(40);
  const wallet = db.put({name:"A", address, privateKey});
  const id = wallet.id;
  assert.throws(() => db.put({name:"B", address, privateKey}), /使用/);
  assert.deepEqual(Object.keys(db.wallet(id)).sort(),["address","id","name","signer"]);
  assert.equal(db.signer(id).privateKey, "0x"+privateKey);
  db.put({name:"A2",address}, id);
  assert.equal(db.wallet(id).name, "A2");
  const task: Task = {walletId:id, status:"running",mode:"new",leader:"0x"+"2".repeat(40),ratio:"0.1",
    maxNotional:"500",maxLeverage:5,slippage:"0.01",comparison:[],updatedAt:0,managed:["ETH"],locked:["BTC"],
    guards:{},initialized:true,retries:{ETH:{count:2,until:50}}};
  db.save(task);
  assert.throws(() => db.delete(id),/停止/);
  assert.throws(() => db.put({name:"new",address},id), /停止/);
  const entry: Execution = {walletId:id, time:1234,source:"timer",coin:"ETH",before:"0",target:"2",
    side:"buy",size:"2",result:"failed",reason:"test "+privateKey,latency:null};
  const output = t.mock.method(console,"log", () => {});
  db.log(entry);
  assert.equal(JSON.stringify(output.mock.calls).includes(privateKey),false);
  assert.equal(db.logs(id,1,30).items[0].reason, "test [REDACTED]");
  for (const f of readdirSync(env.DATA_DIR)) assert.equal(readFileSync(join(env.DATA_DIR,f)).includes(privateKey),false);
  const nonce = db.nonce(wallet.signer);
  assert.ok(db.nonce(wallet.signer.toUpperCase()) > nonce);
  db.close();
  assert.throws(() => new Ledger(file, randomBytes(32),network));
  assert.throws(() => new Ledger(file,key,"testnet"));
  db = new Ledger(file,settings(env).key,network);
  assert.ok(db.nonce(wallet.signer) > nonce+1);
  assert.equal(db.signer(id).privateKey,"0x"+privateKey);
  assert.deepEqual(db.task(id),task);
  assert.equal(db.logs(id,1,30).total,1);
  db.save({...task,status:"stopped"});
  const next = {name:"A",address:"0x"+"3".repeat(40)};
  assert.throws(() => db.put(next,id));
  db.put({...next,privateKey},id);
  assert.equal(db.task(id),null);
  assert.equal(db.logs(id,1,30).total,0);
  db.close();
  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE wallets SET address=?").run(address);
  raw.close();
  db = new Ledger(file,key,network);
  assert.throws(() => db.signer(id));
  db.close();
  unlinkSync(join(env.KEY_DIR,"mainnet.key"));
  assert.throws(() => settings(env),/missing key/);
  assert.throws(() => settings({...env,HL_NETWORK:"typo"}), /HL_NETWORK/);
  assert.notEqual(settings({...env, HL_NETWORK:"testnet"}).file, file);
});

test("AC-14 已启动实例必须独占数据库，阻止同卷双进程重复调仓", t => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const file = join(dir,"test.sqlite");
  const key = randomBytes(32);
  const db = new Ledger(file,key,"testnet");
  t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });
  assert.throws(() => new Ledger(file,key,"testnet"),/locked/);
});
