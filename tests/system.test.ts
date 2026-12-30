// HTTP -> validated task -> encrypted SQLite -> real HL SDK -> fake wire.
// No real wallet, HD seed, signed data, or transaction leaves this test.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Decimal } from "decimal.js";
import { Ledger } from "../src/store.js";
import { makeServer } from "../src/http.js";
import { Hyperliquid } from "../src/exchange.js";
import { Engine } from "../src/engine.js";
import type { Execution, Overview } from "../src/types.js";

test("AC-03/13/14/15/19 经 HTTP 真实签名、重启重读、分段反手、平仓、日志分页（模拟撮合）", async t => {
  const home = mkdtempSync(join(tmpdir(),"mirror-system-"));
  const master = randomBytes(32);
  const key = generatePrivateKey();
  const addr = privateKeyToAccount(key).address.toLowerCase();
  const leader = "0x"+"4".repeat(40);
  const config = {leader,mode:"sync",ratio:"0.1",maxNotional:"2000",maxLeverage:3};
  const localFetch = globalThis.fetch;
  const size: Record<string,string> = {[addr]:"0", [leader]:"10"};
  const orders: {a:number;s:string;r:boolean;b:boolean;c:string}[] = [];
  let lastNonce = 0;
  t.mock.method(globalThis,"fetch",async (url:URL,init:RequestInit) => {
    assert.equal(new URL(url).origin,"https://api.hyperliquid-testnet.xyz");
    const msg = JSON.parse(String(init.body));
    assert(!JSON.stringify(msg).includes(key.slice(2)));
    switch (msg.type) {
      case "userRole": return Response.json({role:"user"});
      case "clearinghouseState": {
        const szi = size[msg.user];
        assert.notEqual(szi,undefined);
        return Response.json({
          time:Date.now(),marginSummary:{accountValue:"3000",totalMarginUsed:"200"}, withdrawable:"2800",
          assetPositions:szi==="0"?[]:[{type:"oneWay",position:{
            coin:"SOL",szi,entryPx:"100",positionValue:new Decimal(szi).abs().mul(100).toFixed(),
            unrealizedPnl:"0",liquidationPx:null,leverage:{type:"cross",value:msg.user===addr?3:5}
          }}]
        });
      }
      case "metaAndAssetCtxs":
        return Response.json([{universe:[{name:"SOL",szDecimals:2,maxLeverage:20}]},[{midPx:"100",markPx:"100"}]]);
      case "spotClearinghouseState": return Response.json({balances:[{coin:"USDC",total:"12.3"}]});
      case "openOrders": case "userFills": case "userFillsByTime": return Response.json([]);
    }
    assert.ok(msg.signature && msg.nonce > lastNonce);
    lastNonce = msg.nonce;
    if (msg.action.type === "updateLeverage") {
      assert.equal(msg.action.leverage,3);
      return Response.json({status:"ok",response:{type:"default"}});
    }
    assert.equal(msg.action.type,"order");
    const [o] = msg.action.orders;
    assert.equal(o.t.limit.tif, "Ioc");
    orders.push(o);
    size[addr] = new Decimal(size[addr]).plus(o.b ? o.s : "-"+o.s).toFixed();
    return Response.json({status:"ok",response:{type:"order",data:{statuses:[{filled:{totalSz:o.s,avgPx:"100",oid:orders.length}}]}}});
  });
  const boot = async () => {
    const db = new Ledger(join(home,"test.sqlite"),master,"testnet");
    const hl = new Hyperliquid("testnet",s=>db.nonce(s));
    hl.watch = () => () => {};
    const engine = new Engine(db,hl);
    const server = makeServer("testnet",db,engine,hl);
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    engine.start();
    await engine.idle();
    const base = "http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api";
    return {
      async call<T=Overview>(path:string,method="GET",body?:unknown) {
        const res = await localFetch(base+path,{method,body:JSON.stringify(body),headers:{"Content-Type":"application/json"}});
        const text = await res.text();
        assert.equal(text.includes(key.slice(2)),false);
        assert.equal(res.status,200,text.slice(0,160));
        return JSON.parse(text) as T;
      },
      async stop() {
        await engine.shutdown();
        await new Promise<void>(resolve=>server.close(()=>resolve()));
        hl.close();
        db.close();
      }
    };
  };
  let app = await boot();
  t.after(async()=>{ await app.stop(); rmSync(home,{recursive:true,force:true}); });
  const w = (await app.call("/wallets","POST",{name:"A",address:addr,privateKey:key})).wallets[0];
  const path = "/wallets/"+w.id;
  await app.call(path+"/task","PUT",config);
  await app.call(path+"/command","POST",{command:"start"});
  assert.equal(size[addr],"1");
  await app.call(path+"/task","PUT",{...config,ratio:"0.2"});
  assert.equal(size[addr],"2");
  await app.stop();
  size[leader] = "-5";
  app = await boot();
  assert.equal(size[addr],"-1");
  assert.deepEqual(orders.map(o=>[o.s,o.r,o.b]),[["1",false,true],["1",false,true],["2",true,false],["1",false,false]]);
  const dash = await app.call<{positions:{size:string}[]; usdc:string}>(path+"/dashboard");
  assert.equal(dash.positions[0].size,"-1");
  assert.equal(dash.usdc,"12.3");
  await app.call(path+"/command","POST",{command:"close"});
  assert.equal(size[addr],"0");
  assert.equal(orders.at(-1)?.r,true);
  assert.equal(new Set(orders.map(o=>o.c)).size,5);
  const {items,total} = await app.call<{items:Execution[];total:number}>(path+"/logs?page=2&limit=2");
  assert.ok(total>=5);
  assert.equal(items.length,2);
  assert.ok(items.every(x=>x.walletId===w.id && x.coin==="SOL"));
});
