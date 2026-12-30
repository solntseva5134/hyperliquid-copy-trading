// Offline browser acceptance: real React, HTTP, SQLite, Engine. A deterministic
// fake venue is injected here only. This file is not in the service image.
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright-core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Decimal } from "decimal.js";
import { Engine } from "../src/engine.js";
import { makeServer } from "../src/http.js";
import { Ledger } from "../src/store.js";
import type { Exchange, Order, Fill } from "../src/types.js";

const leader = "0x4cfa6404f80c92931ef3a1835f39da193c270b0d";
const coins = ["BTC","ETH","SOL"];
const marks = ["100000","2500","100"];
const positions: Record<string, Record<string,string>> = {[leader]:{BTC:"0.02",ETH:"-0.4"}};
const history: Record<string, Fill[]> = {};
const orders: Order[] = [];
let onFill: ((coin:string,time:number)=>void) | undefined;
const venue: Exchange & {verify():Promise<void>} = {
  async verify() {},
  async markets() {
    return Object.fromEntries(coins.map((coin,asset) => [coin,{
      coin,asset,mark:marks[asset],mid:marks[asset],szDecimals:[5,4,2][asset],maxLeverage:20
    }]));
  },
  async state(address) {
    const rows = Object.entries(positions[address] ?? {}).filter(([,v])=>v!=="0").map(([coin,size]) => {
      const mark = marks[coins.indexOf(coin)];
      return {coin,size,entry:mark,mark,notional:new Decimal(size).abs().mul(mark).toFixed(),pnl:"0",
        leverage:address===leader?5:3,cross:true,liquidation:null};
    });
    const margin = Decimal.sum(0,...rows.map(r=>r.notional)).div(3).toFixed(2);
    return {positions:rows,value:"3000",margin,withdrawable:new Decimal(3000).minus(margin).toFixed()};
  },
  async dashboard(address) {
    return {...await this.state(address),usdc:"800",fills:history[address] ?? [],orders:[],updatedAt:Date.now()};
  },
  watch(_address,fn) { onFill=fn; return () => {onFill=undefined;}; },
  async leverage(_s,_a,lev,cross) { assert.equal(lev,3);assert.equal(cross,true); },
  async order({address},order) {
    orders.push(order);
    const coin=coins[order.asset], mark=marks[order.asset];
    const book=positions[address] ??= {};
    const qty=new Decimal(order.size);
    const before=new Decimal(book[coin] ?? "0");
    const after=before.add(order.buy?qty:qty.neg());
    if(order.reduceOnly) assert.ok(before.abs().gt(after.abs()) && before.mul(after).gte(0));
    book[coin]=after.toFixed();
    (history[address] ??= []).unshift({coin,side:order.buy?"buy":"sell",price:mark,size:order.size,
      time:Date.now(),fee:qty.mul(mark).mul("0.00045").toFixed(),pnl:"0"});
    return { filled:order.size };
  },
  close() {}
};
const db=new Ledger(":memory:",randomBytes(32),"testnet");
const engine = new Engine(db,venue);
const server=makeServer("testnet",db,engine,venue);
server.listen(0,"127.0.0.1");
await once(server,"listening");
engine.start();
const browser=await chromium.launch(process.env.CHROME_BIN ? {executablePath:process.env.CHROME_BIN} : {channel:"chrome"});
const page=await browser.newPage({viewport:{width:1600,height:800}});
page.setDefaultTimeout(12_000);
const errors:string[]=[];
page.on("pageerror",e=>errors.push(e.message));
const stepNames: string[]=[];
const frames=process.env.DEMO_FRAMES;
if(frames) mkdirSync(frames,{recursive:true});
const click=(name:string)=>page.getByRole("button",{name,exact:true}).click();
const input=(name:string)=>page.locator('input[name="'+name+'"]');
const visible=(name:string)=>page.getByText(name,{exact:true}).first().waitFor();
async function step(description:string) {
  stepNames.push(description);
  console.info("OK",stepNames.length,description);
  if(frames) {
    await page.mouse.move(10,10);
    await page.waitForTimeout(180);
    await page.screenshot({path:frames+"/"+String(stepNames.length).padStart(2,"0")+".png",animations:"disabled"});
    writeFileSync(frames+"/captions.json", JSON.stringify(stepNames));
  }
}
async function add(name:string) {
  await click("添加钱包");
  const secret=generatePrivateKey();
  const address=privateKeyToAccount(secret).address.toLowerCase();
  await input("name").fill(name);
  await input("address").fill(address);
  await page.locator("input[type=password]").fill(secret);
  if(name.endsWith("A")) await step("新建钱包 A。主账户地址用于查询，签名私钥只在保存时提交。");
  await click("保存钱包");
  await visible("账户余额");
  await visible("$3,000.00");
  assert.ok(!(await page.content()).includes(secret.slice(2)));
  assert.equal(await page.locator("input[type=password]").count(),0);
  return address;
}
async function configure(fresh:boolean) {
  await click("跟单任务");
  await click("配置跟单任务");
  await input("leader").fill(leader);
  await input("maxNotional").fill("1000");
  if (fresh) {
    await page.getByText("只跟新单",{exact:false}).first().click();
    await input("ratio").fill("0.2");
  }
  await step(fresh?"钱包 B 选择只跟新单，比例 20%。两个钱包共享同一个 Leader。":"钱包 A 选择仓位同步，比例 10%，上限 1,000 美元，最大杠杆 3 倍。");
  await click("保存配置");
  await click("启动跟单");
  if (!fresh) await step("保存配置不会自动启动。确认地址、跟单比例、杠杆及滑点后再启动。");
  await click("确认启动跟单");
  await visible("运行中");
  await visible("ETH");
}
async function fill(coin:string,size:string) {
  positions[leader][coin]=size;
  assert.ok(onFill);
  onFill(coin, Date.now());
  await engine.idle();
  const refreshed=page.waitForResponse(r=>r.url().endsWith("/api/overview"));
  await click("刷新");
  await refreshed;
  await page.waitForTimeout(100);
}
try {
  await page.goto("http://127.0.0.1:"+(server.address() as AddressInfo).port);
  await visible("添加钱包");
  await step("Mirror 个人跟单演练。浏览器连接本机服务，所有账户与成交均为离线模拟。");
  const a=await add("钱包 A");
  await step("看板展示账户价值、可提现金额、已用保证金和现货 USDC。此时还没有持仓。");
  await configure(false);
  assert.deepEqual({...positions[a]},{BTC:"0.002",ETH:"-0.04"});
  await step("A 同步已有的 BTC 多仓和 ETH 空仓。正数代表多仓，负数代表空仓。");
  await click("钱包看板");
  await visible("BTC");
  await step("回到看板核对持仓。Leader 杠杆为 5 倍，A 受设置限制只使用 3 倍。");
  const b=await add("钱包 B");
  await configure(true);
  assert.equal(await page.getByText("锁定",{exact:true}).count(),2);
  assert.equal(Object.hasOwn(positions,b),false);
  await step("B 先锁定已有的 BTC 和 ETH，不建仓。Leader 归零后才解锁对应币种。");
  await fill("SOL","10");
  await visible("SOL");
  assert.equal(positions[a].SOL,"1"); assert.equal(positions[b]?.SOL,"2");
  await step("Leader 新开 10 SOL 多仓。B 跟随 20%，本次买入 2 SOL，偏差归零。");
  await page.locator("select").selectOption({index:0});
  await visible("钱包 A");
  await step("切换回钱包 A。同一笔 Leader 成交触发买入 1 SOL，符合 10% 的比例。");
  await fill("SOL","20");
  assert.equal(positions[a].SOL,"2");
  await step("Leader 加仓至 20 SOL，A 只补差额 1 SOL，实际持仓变为 2 SOL。");
  await fill("SOL","10");
  assert.equal(positions[a].SOL,"1");
  await step("Leader 减半后，A 用 reduceOnly 卖出 1 SOL，避免减仓单意外开反向仓位。");
  await click("执行日志");
  await visible("Leader 成交");
  await step("执行日志展示调仓前仓位、目标、方向、数量与结果。这里的延迟仅代表模拟环境。");
  await click("跟单任务");
  await click("编辑参数");
  await input("ratio").fill("0.2");
  await page.locator('dialog input[type=checkbox]').check();
  await step("将 A 的比例从 10% 调至 20%。勾选确认后保存并调仓，无需重启任务。");
  await click("保存并调仓");
  await visible("20%");
  assert.deepEqual({...positions[a]},{BTC:"0.004",ETH:"-0.08",SOL:"2"});
  await step("配置生效：A 的 BTC、ETH 和 SOL 同时按新目标补齐，三行偏差均为零。");
  await fill("SOL","-10");
  assert.equal(positions[a].SOL,"-2");
  await step("Leader 将 SOL 从多翻空。先以只减仓单平掉多仓，确认成交后再开 2 SOL 空仓。");
  await click("钱包看板");
  await visible("SOL");
  await step("核对 A 的实际持仓：BTC 多仓、ETH 空仓、SOL 空仓，名义价值和方向分列显示。");
  await page.getByText("成交历史",{exact:true}).click();
  await page.locator("tbody tr").first().waitFor();
  await step("成交历史按时间倒序。反手分成两笔卖出，分别对应平多和开空。");
  await click("跟单任务");
  await fill("BTC","0");
  await page.locator("select").selectOption({index:1});
  await visible("钱包 B");
  assert.deepEqual(db.tasks().find(t=>t.mode==="new")!.locked,["ETH"]);
  await step("Leader 平掉 BTC。B 的 BTC 解锁，ETH 继续锁定；尚未重新开仓时 B 不操作 BTC。");
  await fill("BTC","0.02");
  assert.equal(positions[b]?.BTC,"0.004");
  await step("Leader 再次开 BTC 多仓。解锁后的 B 按 20% 买入 0.004 BTC。");
  await click("暂停");await click("确认暂停跟单");await visible("已暂停");
  await fill("SOL","0");
  assert.equal(positions[b]?.SOL,"-2");
  await step("暂停 B 后，Leader 平掉 SOL。B 保留原仓位，表中仍是暂停前的快照。");
  await click("恢复跟单");await click("确认恢复跟单");await visible("运行中");
  assert.equal(positions[b]?.SOL,"0");
  await step("恢复时立即对账。B 发现 SOL 目标为零，按实际持仓数量买入平空。");
  await click("停止");await page.getByText("平掉跟随币种",{exact:true}).click();
  await step("停止时可以保留仓位，也可只平跟随币种。这里选择平仓并停止。");
  await click("确认停止并平仓");await visible("已停止");
  await click("钱包看板");await visible("暂无仓位");
  assert.equal(positions[b]?.BTC,"0");
  await step("B 已停止，跟随仓位归零。A 的任务独立运行，不受 B 停止的影响。");
  await click("执行日志");await visible("停止平仓");
  await step("最后检查日志：恢复时平掉 SOL，停止时平掉 BTC。离线演练结束，主网需独立验收。");
  assert.equal(db.tasks().find(t=>t.mode==="sync")!.status,"running");
  assert.deepEqual(errors,[]);
  console.log("browser acceptance PASS",orders.length,"offline orders");
} finally {
  await browser.close();
  server.close();
  await engine.shutdown();
  db.close();
}
