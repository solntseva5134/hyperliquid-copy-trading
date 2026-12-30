import { test } from "node:test";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { makeServer } from "../src/http.js";
import { Ledger } from "../src/store.js";
import type { Task } from "../src/types.js";

test("AC-02/20 HTTP 钱包 CRUD、不回显、同源、白名单与输入校验", async t => {
  const ledger = new Ledger(":memory:",randomBytes(32),"testnet");
  const server = makeServer("testnet", ledger, {
    configure: async () => {}, command: async () => {}
  }, {
    async verify() {}, async dashboard() { throw new Error("internal"); }
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => { server.close(); ledger.close(); });
  const url = "http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api";
  const privateKey = randomBytes(32).toString("hex");
  const address = "0x"+"1".repeat(40);
  const wallet = {name:"Alice",address,privateKey};
  async function call(path:string, method="GET", body?: unknown, status=200, headers = {}) {
    const res = await fetch(url+path, { method, headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(body) });
    const raw = await res.text();
    assert.equal(raw.includes(privateKey),false);
    assert.equal(res.status,status,raw.slice(0,150));
    return JSON.parse(raw);
  }
  await call("/wallets","POST",wallet,403,{Origin:"https://evil.invalid"});
  await call("/wallets","POST",wallet,415,{"Content-Type":"text/plain"});
  await call("/wallets","POST",{...wallet,privateKey:"0".repeat(64)},400);
  await call("/wallets","POST",{...wallet,privateKey:undefined},400);
  await call("/wallets","POST",{...wallet,name:privateKey},400);
  assert.deepEqual(await call("/overview"),{network:"testnet",wallets:[]});
  const {wallets:[saved]} = await call("/wallets","POST",wallet);
  assert.deepEqual(Object.keys(saved).sort(),["address","id","name","signer","task"]);
  const path = "/wallets/"+saved.id;
  await call("/wallets","POST",wallet,409);
  await call(path,"PUT",{name:"Wallet",address});
  assert.equal(ledger.signer(saved.id).privateKey,"0x"+privateKey);
  const task: Task = {walletId:saved.id,status:"running",leader:"0x"+"b".repeat(40),mode:"sync",ratio:"0.1",maxNotional:"500",
    slippage:"0.01",maxLeverage:3,comparison:[],updatedAt:1,managed:["BTC"],guards:{},retries:{},locked:[],initialized:true};
  ledger.save(task);
  assert.equal("guards" in (await call("/overview")).wallets[0].task,false);
  ledger.save({...task,initialized:false,mode:"new"});
  assert.equal((await call("/overview")).wallets[0].task.pendingBaseline,true);
  ledger.save(task);
  assert.equal((await call("/overview")).wallets[0].task.pendingBaseline,false);
  await call(path,"DELETE",undefined,409);
  await call(path+"/task","PUT",{...task,ratio:"-0.05"},400);
  await call(path+"/command","POST",{command:"deploy"},400);
  await call(path+"/logs?page=-2","GET",undefined,400);
  await call(path+"/dashboard","GET",undefined,502);
  assert.deepEqual(await call(path+"/logs"),{items:[],total:0});
  ledger.save({...task,status:"stopped"});
  assert.deepEqual((await call(path,"DELETE")).wallets,[]);
  await call(path+"/dashboard","GET",undefined,404);
});
