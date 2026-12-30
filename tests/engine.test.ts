import test from "node:test";
import assert from "node:assert/strict";
import { Engine, TaskError } from "../src/engine.js";
import { D } from "../src/rules.js";
import type {
  Config, Exchange, Execution, Market, Order, Signer, Store, Task, Wallet
} from "../src/types.js";

const cfg: Config = {
  leader: "L", mode: "sync", ratio: "0.1", maxLeverage: 5, maxNotional: "10000", slippage: "0.01"
};
const coins = ["BTC", "ETH", "SOL", "DOGE"];
const prices = ["100000", "2000", "100", "1"];

class Memory implements Store {
  rows = new Map<string,Task>();
  logs: Execution[] = [];
  wallet(id:string): Wallet { return { id, address:id, signer:id, name:id }; }
  wallets() { return ["A","B","C"].map(id => this.wallet(id)); }
  signer(id:string) { return { address:id, privateKey:"test" }; }
  tasks() { return structuredClone([...this.rows.values()]); }
  task(id:string) { return structuredClone(this.rows.get(id) ?? null); }
  save(t:Task) { this.rows.set(t.walletId,structuredClone(t)); }
  log(entry:Execution) { this.logs.push(structuredClone(entry)); }
}

class Venue implements Exchange {
  holdings: Record<string,Record<string,string>> = { L:{}, L2:{}, A:{}, B:{}, C:{} };
  sent: (Order & { address:string })[] = [];
  settings: unknown[][] = [];
  watchers = new Map<string,(coin:string,time:number)=>void>();
  reads: string[] = [];
  frozen: Record<string,Record<string,string>> = {};
  reject = "";
  offline = "";
  partial = false;
  timeout = false;
  active = 0;
  maxActive = 0;
  marketsIndex: Record<string,Market> = Object.fromEntries(coins.map((coin,asset) =>
    [coin,{coin,asset,szDecimals:4,mark:prices[asset],mid:prices[asset],maxLeverage:20}]));
  async markets() { return this.marketsIndex; }
  async state(address:string) {
    this.reads.push(address);
    if (this.offline === address) throw new Error("HL unavailable");
    const positions = Object.entries(this.frozen[address] ?? this.holdings[address])
      .filter(([,size]) => size !== "0")
      .map(([coin,size]) => ({
        coin, size, entry:"1", mark:"1", notional:"1", pnl:"0", liquidation:null,
        leverage:coin === "BTC" ? 10 : 3, cross:coin !== "ETH"
      }));
    return { positions, value:"1", withdrawable:"0", margin:"0" };
  }
  async dashboard(address:string) {
    return { ...await this.state(address), usdc:"0", orders:[], fills:[], updatedAt:1 };
  }
  watch(address:string, fn:(coin:string,time:number)=>void) {
    assert(!this.watchers.has(address), "one fill subscription per leader");
    this.watchers.set(address,fn);
    return () => this.watchers.delete(address);
  }
  async leverage(s:Signer, asset:number, leverage:number, cross:boolean) {
    this.settings.push([s.address, asset, leverage, cross]);
  }
  async order(s:Signer, o:Order) {
    this.sent.push({ ...o, address:s.address });
    if (this.reject === s.address) return {filled:"0",error:"Insufficient margin"};
    this.maxActive = Math.max(this.maxActive, ++this.active);
    await new Promise<void>(resolve => setImmediate(resolve));
    this.active--;
    const holdings = this.holdings[s.address];
    const coin = coins[o.asset];
    const old = new D(holdings[coin] ?? "0");
    const qty = new D(o.size).div(this.partial ? 2 : 1);
    const post = old.add(o.buy ? qty : qty.neg());
    if (o.reduceOnly) assert(post.abs().lt(old.abs()) && old.times(post).gte(0));
    holdings[coin] = post.toFixed();
    if (this.timeout) throw new Error("transport timeout");
    return { filled:qty.toFixed() };
  }
  close() {}
}

function fixture(t: {after(fn:()=>Promise<void>):void}) {
  let now = 1_700_000_000_000;
  const db = new Memory(), ex = new Venue();
  const create = () => {
    const e = new Engine(db,ex,()=>now);
    e.start();
    t.after(()=>e.shutdown());
    return e;
  };
  const e = create();
  async function run(id="A", config=cfg) {
    await e.configure(id,config);
    await e.command(id,"start");
  }
  return {db, ex, e, run, create, tick:(ms=4000) => now += ms};
}

test("AC-03–11: two wallets; fills, lock, reduce, flip, flat and reopen",async t => {
  const {ex,db,e,run,tick} = fixture(t);
  const {L,A,B} = ex.holdings;
  Object.assign(L, { BTC:"0.01", ETH:"-1" });
  A.DOGE = "100"; B.BTC = "0.1"; // unrelated manual positions
  await Promise.all([run(),run("B",{...cfg,mode:"new",ratio:"0.2"})]);
  assert.deepEqual({...A},{ BTC:"0.001", ETH:"-0.1", DOGE:"100" });
  assert.deepEqual({...B},{ BTC:"0.1" });
  assert.deepEqual(ex.settings,[["A",0,5,true],["A",1,3,false]]);
  assert.deepEqual(db.task("B")!.locked,["BTC","ETH"]);
  assert.equal(db.task("B")!.comparison.every(c=>c.locked),true);
  assert.equal(ex.watchers.size,1);
  ex.reads = [];
  tick(); await e.poll();
  assert.equal(ex.reads.filter(a=>a==="L").length,1);
  assert.equal(ex.sent.length,2); // no adjustment while leader order resting
  L.SOL = "10";
  ex.watchers.get("L")!("SOL",tick()-137);
  await e.idle();
  assert.equal(A.SOL,"1"); assert.equal(B.SOL,"2");
  assert.equal(db.logs.find(l=>l.coin==="SOL" && l.result==="filled")?.latency,137);
  L.SOL = "20"; tick(); await e.poll();
  assert.equal(A.SOL,"2"); assert.equal(B.SOL,"4");
  L.SOL = "10"; tick(); await e.poll();
  assert.equal(A.SOL,"1"); assert.equal(B.SOL,"2");
  assert(ex.sent.slice(-2).every(x=>x.reduceOnly && !x.buy));
  L.SOL = "-10"; tick(); await e.poll();
  assert.equal(A.SOL,"-1"); assert.equal(B.SOL,"-2");
  assert.deepEqual(ex.sent.filter(x=>x.address==="A").slice(-2).map(x=>x.reduceOnly),[true,false]);
  L.SOL = "0"; L.BTC = "0"; tick(); await e.poll();
  assert.equal(A.SOL,"0"); assert.equal(B.SOL,"0");
  assert.equal(A.BTC,"0"); assert.equal(B.BTC,"0.1");
  assert.deepEqual(db.task("B")!.locked,["ETH"]);
  L.BTC = "0.02"; tick(); await e.poll();
  assert.equal(A.BTC,"0.002"); assert.equal(B.BTC,"0.004");
  assert.equal(A.DOGE,"100");
  assert(ex.sent.every(x=>/^0x[0-9a-f]{32}$/.test(x.cloid)));
});

test("AC-12–16: timer, config, restart, pause, stop and leader switch",async t => {
  const {e,db,ex,run,tick,create} = fixture(t);
  const {L,L2,A,B} = ex.holdings;
  Object.assign(L,{ BTC:"0.02", ETH:"-1" });
  await run(); await run("B",{ ...cfg,mode:"new" });
  A.ETH = "-0.05";
  tick(32000); await e.poll();
  assert.equal(A.ETH,"-0.1");
  assert(db.logs.some(x=>x.coin==="ETH" && x.result==="filled" && x.source==="timer"));
  await e.configure("A",{...cfg,ratio:"0.2"});
  assert.equal(A.ETH,"-0.2"); assert.equal(A.BTC,"0.004");
  await e.shutdown();
  L.BTC = "0.03"; L.ETH = "0"; tick(32000);
  const r = create(); await r.idle();
  assert.equal(A.BTC,"0.006"); assert.equal(A.ETH,"0");
  assert.deepEqual(db.task("B")!.locked,["BTC"]);
  await r.command("A","pause"); L.SOL = "10"; tick(); await r.poll();
  assert.equal(A.SOL,undefined); assert.equal(B.SOL,"1");
  await r.command("A","resume"); assert.equal(A.SOL,"2");
  await assert.rejects(r.configure("B",{...cfg,leader:"L2"}),TaskError);
  B.DOGE = "12"; await r.command("B","close");
  assert.equal(B.SOL,"0"); assert.equal(B.DOGE,"12");
  assert.equal(db.task("B")!.status,"stopped");
  L2.ETH = "-2"; await r.configure("B",{...cfg,leader:"L2"}); await r.command("B","start");
  L.SOL = "20"; L2.ETH = "-3"; tick(); await r.poll();
  assert.equal(A.SOL,"4"); assert.equal(B.ETH,"-0.3"); assert.equal(B.SOL,"0");
  await r.command("A","stop"); assert.equal(A.SOL,"4");
});

test("AC-17–19: capped target, leader errors and independent rejection backoff",async t => {
  const {e,run,ex,db,tick} = fixture(t);
  ex.holdings.L.SOL = "20";
  ex.reject = "C";
  await Promise.all([run("A",{...cfg,maxNotional:"100"}),run("C")]);
  assert.equal(ex.holdings.A.SOL,"1");
  assert(db.logs.some(x=>x.walletId==="A" && x.reason.includes("截断")));
  assert(db.logs.some(x=>x.walletId==="C" && x.reason.includes("Insufficient margin")));
  ex.holdings.L.SOL = "30";
  tick(); await e.poll();
  assert.equal(ex.sent.filter(o=>o.address==="C").length,1);
  tick(16000); await e.poll();
  assert.equal(ex.sent.filter(o=>o.address==="C").length,2);
  ex.offline = "L"; ex.holdings.L.SOL = "0";
  tick(32000); await e.poll();
  assert.equal(ex.holdings.A.SOL,"1");
  assert(db.logs.some(l=>l.reason.includes("HL unavailable")));
  ex.offline = ""; tick(); await e.poll();
  assert.equal(ex.holdings.A.SOL,"0");
});

test("persisted fence suppresses stale snapshots, burst is serialized, partial flip waits for zero",async t => {
  const {e,ex,run,create,tick} = fixture(t);
  const {L,A} = ex.holdings;
  L.SOL = "10";
  ex.frozen.A = {};
  await run();
  L.SOL = "20";
  for (let i=0; i<20; i++) ex.watchers.get("L")!("SOL", tick(1));
  await e.idle();
  assert.equal(ex.sent.length,1);
  await e.shutdown(); const r = create(); await r.idle();
  assert.equal(ex.sent.length,1);
  delete ex.frozen.A; tick(); await r.poll();
  assert.equal(A.SOL,"2"); assert.equal(ex.sent.length,2);
  ex.partial = true; L.SOL = "-10"; tick(); await r.poll();
  assert.equal(A.SOL,"1"); assert.equal(ex.sent.length,3);
  ex.partial = false; tick(32000); await r.poll();
  assert.equal(A.SOL,"-1"); assert.equal(ex.maxActive,1);
});

test("unknown IOC outcome is not replayed after restart; close retries partial and leaves dust-free", async t => {
  const {e,db,ex,run,tick,create} = fixture(t);
  ex.holdings.L.SOL = "11";
  ex.timeout = true;
  await run();
  assert.equal(ex.holdings.A.SOL,"1.1");
  await e.shutdown(); ex.timeout = false;
  const r = create(); await r.idle(); tick(32000); await r.poll();
  assert.equal(ex.sent.length,1);
  ex.partial = true; await r.command("A","close");
  assert.equal(db.task("A")!.status,"closing");
  ex.partial = false; tick(32000); await r.poll();
  assert.equal(db.task("A")!.status,"stopped");
  assert.equal(ex.holdings.A.SOL,"0");
});

test("reversal to a sub-minimum open flattens first, never sends a dusty open", async t => {
  const {db,ex,run} = fixture(t);
  ex.holdings.L.SOL = "-0.7";
  ex.holdings.A.SOL = "0.06";
  await run();
  assert.equal(ex.holdings.A.SOL,"0");
  assert.equal(ex.sent.length,1);
  assert.equal(ex.sent[0].reduceOnly,true);
  assert(db.logs.some(l=>l.result==="skipped" && l.reason.includes("$10")));
});

test("startup fail-closed; persisted new-only locks survive failed restart and unlock at observed zero", async t => {
  const {ex,db,e,run,tick,create} = fixture(t);
  const {L,B} = ex.holdings;
  Object.assign(L,{BTC:"0.01",ETH:"-1"});
  ex.offline = "L";
  await run("B",{...cfg,mode:"new"});
  assert.equal(ex.sent.length,0);
  assert.equal(db.task("B")!.initialized,false);
  ex.offline = "B"; tick(); await e.poll();
  assert.deepEqual(db.task("B")!.locked,["BTC","ETH"]); // follower outage cannot shift lock boundary
  ex.offline = ""; L.SOL = "12"; tick(); await e.poll();
  assert.equal(B.SOL,"1.2");
  await e.shutdown();
  ex.offline = "L"; L.BTC = "0"; L.SOL = "0";
  const r = create(); await r.idle();
  assert.deepEqual(db.task("B")!.locked,["BTC","ETH"]);
  assert.equal(B.SOL,"1.2");
  ex.offline = ""; tick(); await r.poll();
  assert.deepEqual(db.task("B")!.locked,["ETH"]);
  assert.equal(B.SOL,"0");
  L.BTC = "0.03"; tick(); await r.poll();
  assert.equal(B.BTC,"0.003");
});

test("pause is nontrading even through queued edits, manual unrelated fills, and restart", async t => {
  const {e,db,ex,run,tick,create} = fixture(t);
  const {L,A} = ex.holdings;
  L.SOL = "10"; await run();
  const late = ex.watchers.get("L")!;
  await e.command("A","pause");
  await e.configure("A",{...cfg,ratio:"0.3"});
  L.SOL = "20"; A.DOGE = "-15"; A.SOL = "0";
  late("SOL",tick()); await e.idle();
  await e.shutdown();
  const r = create(); tick(32000); await r.poll();
  assert.equal(ex.sent.length,1);
  assert.equal(db.task("A")!.status,"paused");
  await r.command("A","resume");
  assert.equal(A.SOL,"6");
  await r.command("A","close");
  assert.equal(A.SOL,"0"); assert.equal(A.DOGE,"-15");
});

test("running parameter changes immediately apply leverage cap even at target size", async t => {
  const {e,ex,run} = fixture(t);
  ex.holdings.L.SOL = "10";
  await run();
  await e.configure("A",{...cfg,maxLeverage:2});
  assert.deepEqual(ex.settings.at(-1),["A",2,2,true]);
  assert.equal(ex.sent.length,1);
});

test("rejected increase never suppresses a new risk-reducing close", async t => {
  const {e,ex,run,tick} = fixture(t);
  const {L,A} = ex.holdings;
  L.SOL = "10"; await run();
  ex.reject = "A"; L.SOL = "20"; tick(); await e.poll();
  assert.equal(A.SOL,"1");
  ex.reject = ""; L.SOL = "0"; tick(); await e.poll();
  assert.equal(A.SOL,"0");
  assert(ex.sent.at(-1)?.reduceOnly);
});

test("early manual reduction is repaired by timer; visible IOC clears fence without another order", async t => {
  const {e,db,ex,run,tick} = fixture(t);
  const {L,A} = ex.holdings;
  L.SOL = "10"; await run();
  assert.equal(db.task("A")!.guards.SOL.expected,"1");
  A.SOL = "0.5"; // indistinguishable from a stale snapshot until readback settles
  tick(); await e.poll(); assert.equal(ex.sent.length,1);
  tick(8000); await e.poll();
  assert.equal(A.SOL,"1");
  assert.equal(db.logs.at(-1)?.source,"timer");
  assert.equal(ex.sent.at(-1)?.size,"0.5");
  tick(); await e.poll();
  assert.equal(db.task("A")!.guards.SOL,undefined);
  tick(32000); await e.poll();
  assert.equal(ex.sent.length,2);
  assert.equal(ex.settings.length,1);
});

test("spot and HIP-3 never become managed or trigger a main-market adjustment", async t => {
  const {e,db,ex,run,tick} = fixture(t);
  Object.assign(ex.holdings.L, {"@1":"100","xyz:SOL":"10","SOL/USDC":"25","#1":"30"});
  await run();
  for (const coin of Object.keys(ex.holdings.L)) ex.watchers.get("L")!(coin,tick());
  await e.idle();
  assert.deepEqual(db.task("A")!.managed,[]);
  assert.equal(ex.sent.length,0);
  assert.equal(db.logs.length,1);
});

test("AC-15: a delisted flat coin does not block closing a different live position", async t => {
  const {e,db,ex,run,tick} = fixture(t);
  const {L,A} = ex.holdings;
  Object.assign(L,{BTC:"0.01",SOL:"10"});
  await run();
  L.BTC = "0"; tick(); await e.poll();
  assert.equal(db.task("A")!.guards.BTC.expected,"0");
  delete ex.marketsIndex.BTC;
  await e.command("A","close");
  assert.equal(A.SOL,"0");
  assert.equal(db.task("A")!.status,"stopped");
  assert(!db.logs.some(l=>l.source==="stop" && l.result==="failed"));
});

test("AC-15: no managed coins stop offline; verified flat positions need no market read", async t => {
  const {e,db,ex,run,tick} = fixture(t);
  const {L,A} = ex.holdings;
  L.SOL = "10";
  await run(); await run("B",{...cfg,mode:"new"});
  tick(); await e.poll();
  ex.offline = "B";
  ex.markets = async () => { throw new Error("markets offline"); };
  await e.command("B","close");
  assert.equal(db.task("B")!.status,"stopped");
  A.SOL = "0";
  await e.command("A","close");
  assert.equal(db.task("A")!.status,"stopped");
});

test("AC-15: pending open and live exposure still block stop until readback and valid price", async t => {
  const {e,db,ex,run,tick} = fixture(t);
  ex.holdings.L.SOL = "10";
  await run();
  ex.frozen.A = {};
  const sol = ex.marketsIndex.SOL;
  delete ex.marketsIndex.SOL;
  await e.command("A","close");
  assert.equal(db.task("A")!.status,"closing");
  delete ex.frozen.A;
  tick(); await e.poll();
  assert.equal(db.task("A")!.status,"closing");
  assert.equal(ex.sent.length,1);
  ex.marketsIndex.SOL = sol;
  tick(); await e.poll();
  assert.equal(db.task("A")!.status,"stopped");
  assert.equal(ex.holdings.A.SOL,"0");
  assert.equal(ex.sent.length,2);
});
