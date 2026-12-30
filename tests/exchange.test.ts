import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Hyperliquid } from "../src/exchange.js";

const owner = "0x" + "ab".repeat(20);
const cloid = "0x" + "12".repeat(16);
const order = { asset: 0, buy: false, price: "100", size: "0.5", reduceOnly: true, cloid };

function sample() {
  return {
    marginSummary: { accountValue: "12.82", totalMarginUsed: "3" }, withdrawable: "8.9",
    time: Date.now(),
    assetPositions: [{
      type: "oneWay",
      position: {
        coin: "SOL", szi: "-0.5", entryPx: "98", positionValue: "50.125",
        unrealizedPnl: "-1.125", leverage: { type: "isolated", value: 5 }, liquidationPx: null
      }
    }]
  };
}

type Body = Record<string, unknown>;
function setup(t: TestContext, reply: (x: Body) => unknown, nonce = (_: string) => Date.now()) {
  const calls: Body[] = [];
  // No signed action or test key leaves this process. Exercise the real SDK over a fake wire.
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(new URL(url).origin, "https://api.hyperliquid-testnet.xyz");
    const data = JSON.parse(init.body as string);
    calls.push(data);
    return Response.json(reply(data));
  });
  const exchange = new Hyperliquid("testnet", nonce);
  t.after(() => exchange.close());
  return { exchange, calls };
}

test("one REST read per leader, signed position and exact mark from same snapshot", async t => {
  const { exchange, calls } = setup(t, sample);
  const [a, b] = await Promise.all([exchange.state(owner), exchange.state(owner)]);
  assert.deepEqual(a.positions, [{
    coin: "SOL", size: "-0.5", entry: "98", mark: "100.25", notional: "50.125",
    pnl: "-1.125", leverage: 5, cross: false, liquidation: null
  }]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].user, owner);
});

test("missing, malformed, stale or duplicate state is never interpreted as flat", async t => {
  const input = sample();
  const cases = [
    {},
    { ...input, assetPositions: null },
    { ...input, time: Date.now() - 60_000, assetPositions: [] },
    { ...input, assetPositions: [...input.assetPositions, ...input.assetPositions] },
    { ...input, assetPositions: [{ type: "oneWay", position: { ...input.assetPositions[0].position, szi: "NaN" } }] },
  ];
  const { exchange } = setup(t, () => cases.shift() ?? { ...input, assetPositions: [] });
  for (let i = 0; i < 5; i++) await assert.rejects(exchange.state(owner));
  assert.deepEqual((await exchange.state(owner)).positions, []);
});

test("market metadata keeps original asset indexes across delistings; no spot or HIP-3", async t => {
  const coins = ["OLD", "SOL", "x:ALT", "@1", "PURR/USDC", "NO_MID"];
  const { exchange, calls } = setup(t, () => [
    { universe: coins.map(name => ({ name, szDecimals: 2, maxLeverage: 20, isDelisted: name === "OLD" })) },
    coins.map(name => ({ markPx: "110", midPx: name === "NO_MID" ? null : "111" }))
  ]);
  const markets = await exchange.markets();
  assert.deepEqual(Object.keys(markets), ["SOL"]);
  assert.deepEqual(markets.SOL, { coin: "SOL", asset: 1, szDecimals: 2, maxLeverage: 20, mark: "110", mid: "111" });
  await exchange.markets();
  assert.equal(calls.length, 1);
});

test("dashboard: owner only, spot USDC total, main perp orders & fills (newest first)", async t => {
  const coins = ["SOL", "@1", "xyz:FOO", "PURR/USDC", "BTC"];
  const { exchange, calls } = setup(t, body => {
    switch (body.type) {
      case "clearinghouseState": return sample();
      case "spotClearinghouseState": return { balances: [{ coin: "USDC", total: "2.1", hold: "0.3" }] };
      case "openOrders": return coins.map(coin => ({ coin, side: "A", limitPx: "11", sz: "1.1", timestamp: 55 }));
      case "userFills": return coins.map((coin, i) => ({
        coin, time: i + 1, tid: i, side: "B", px: "12", sz: "0.2", fee: "0.001",
        feeToken: "USDC", dir: "Close Short", closedPnl: "1.2"
      }));
      default: throw Error("unexpected info request");
    }
  });
  const result = await exchange.dashboard(owner);
  assert.equal(result.usdc, "2.1");
  assert.equal(result.value, "12.82");
  assert.equal(result.withdrawable, "8.9");
  assert.equal(result.margin, "3");
  assert.equal(result.orders.length, 2);
  assert.deepEqual(result.orders[0], { coin: "SOL", side: "sell", price: "11", size: "1.1", time: 55 });
  assert.equal(result.fills.length, 2);
  assert.deepEqual(result.fills[0], {
    coin: "BTC", side: "buy", price: "12", size: "0.2", time: 5,
    fee: "0.001", feeToken: "USDC", dir: "Close Short", pnl: "1.2"
  });
  assert.ok(calls.every(c => c.user === owner));
});

test("API signer mismatch (including agent-as-owner) fails before order", async t => {
  const privateKey = generatePrivateKey();
  const agent = privateKeyToAccount(privateKey).address.toLowerCase();
  const { exchange, calls } = setup(t, () => ({ role: "agent", data: { user: "0x" + "cd".repeat(20) } }));
  await assert.rejects(exchange.order({ address: owner, privateKey }, order));
  await assert.rejects(exchange.verify({ address: agent, privateKey }));
  assert.ok(calls.every(c => c.type === "userRole" && c.user === agent));
});

test("SDK signs leverage & IOC as agent, allocates signer nonces, maps partial & raw rejection", async t => {
  const privateKey = generatePrivateKey();
  const agent = privateKeyToAccount(privateKey).address.toLowerCase();
  const signer = { address: owner, privateKey };
  const nonces: string[] = [];
  const statuses = [{ filled: { totalSz: "0.25", avgPx: "100", oid: 42 } }, { error: "Insufficient margin" }];
  const { exchange, calls } = setup(t, body => {
    if (body.type === "userRole") return { role: "agent", data: { user: owner } };
    if ((body.action as Body).type === "updateLeverage") return { status: "ok", response: { type: "default" } };
    return { status: "ok", response: { type: "order", data: { statuses: [statuses.shift()] } } };
  }, address => 1700000000000 + nonces.push(address.toLowerCase()));
  await exchange.leverage(signer, 0, 4, false);
  assert.deepEqual(await exchange.order(signer, order), { filled: "0.25" });
  assert.deepEqual(await exchange.order(signer, order), { filled: "0", error: "Insufficient margin" });
  assert.equal(calls.length, 4);
  assert.equal(calls[0].user, agent);
  assert.deepEqual(nonces, [agent, agent, agent]);
  assert.deepEqual(calls[1].action, { type: "updateLeverage", asset: 0, isCross: false, leverage: 4 });
  assert.equal(calls[2].nonce, 1700000000002);
  assert.match((calls[2].signature as { r: string }).r, /^0x[a-f0-9]{64}$/i);
  assert.deepEqual(calls[2].action, { type: "order", grouping: "na", orders: [{
    a: 0, b: false, p: "100", s: "0.5", r: true, c: cloid, t: { limit: { tif: "Ioc" } }
  }] });
  assert.equal(JSON.stringify(calls).includes(privateKey.slice(2)), false);
});

test("ambiguous exchange response must not be treated as rejection or a confirmed fill", async t => {
  const privateKey = generatePrivateKey();
  const address = privateKeyToAccount(privateKey).address;
  const { exchange } = setup(t, x => x.type === "userRole" ? { role: "user" } : { status: "ok" });
  await assert.rejects(exchange.order({ privateKey, address }, order));
});

test("userFills stream ignores snapshots, other wallets, spot, HIP-3 and post-unsubscribe messages", async t => {
  const { exchange } = setup(t, () => { throw Error("no HTTP"); });
  let deliver!: (event: CustomEvent) => void;
  let stopped = false;
  // Replace the WS transport, not the SDK's own subscription routing.
  Object.assign(exchange, { ws: {
    async subscribe(_channel: string, _payload: unknown, listener: typeof deliver) {
      deliver = listener;
      return { async unsubscribe() { stopped = true; } };
    },
    close() {}
  } });
  const observed: unknown[] = [];
  const off = exchange.watch(owner, (coin, time) => observed.push([coin, time]));
  const send = (user: string, isSnapshot = false) => {
    const fills = ["SOL", "@1", "dex:SOL", "PURR/USDC", "#1"].map(coin => ({ coin, time: 1234 }));
    deliver(new CustomEvent("userFills", { detail: { user, fills, isSnapshot } }));
  };
  send(owner, true);
  send("0x" + "aa".repeat(20));
  send(owner);
  await new Promise(r => setImmediate(r));
  off();
  send(owner);
  assert.deepEqual(observed, [["SOL", 1234]]);
  assert.equal(stopped, true);
});

test("dashboard refresh merges an overlapping fill window without losing same-time partial fills", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const item = {
    coin: "SOL", time: now, tid: 123, oid: 456, side: "A", px: "99", sz: "0.5", fee: "0.01",
    feeToken: "USDC", dir: "Open Short", closedPnl: "0"
  };
  const { exchange, calls } = setup(t, body => {
    switch (body.type) {
      case "clearinghouseState": return sample();
      case "spotClearinghouseState": return { balances: [] };
      case "openOrders": return [];
      case "userFills": return [item];
      case "userFillsByTime": return [item, { ...item, tid: 124, sz: "0.6" }];
      default: throw Error("unexpected endpoint");
    }
  });
  const first = await exchange.dashboard(owner);
  assert.equal(first.fills.length, 1);
  now += 6_000;
  const second = await exchange.dashboard(owner);
  assert.equal(calls.filter(c => c.type === "userFills").length, 1);
  assert.equal(calls.filter(c => c.type === "userFillsByTime").length, 1);
  assert.deepEqual(second.fills.map(x => x.size).sort(), ["0.5", "0.6"]);
});

test("dashboard weight cap leaves room for engine reads; charges expire after 60s", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { LimitedHTTP } = await import("../src/hlTransport.js");
  const http = new LimitedHTTP({ isTestnet: true });
  const { calls } = setup(t, () => []);
  for (let i = 0; i < 52; i++) await http.request("info", { type: "openOrders" });
  await assert.rejects(http.request("info", { type: "openOrders" }), /预算/);
  await http.request("info", { type: "clearinghouseState" });
  assert.equal(calls.length, 53);
  now += 60_001;
  await http.request("info", { type: "openOrders" });
  assert.equal(calls.length, 54);
});

test("freshness: reject a pre-fill snapshot still visible after a 12s order guard expires", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ages = [12_100, 5_001, -5_001, 0];
  const { exchange } = setup(t, () => ({ ...sample(), time: now - ages.shift()! }));
  for (let i = 0; i < 3; i++) await assert.rejects(exchange.state(owner), /快照过期/);
  assert.equal((await exchange.state(owner)).positions.length, 1);
});

test("freshness: a cached snapshot crossing 5s is no longer usable", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { exchange } = setup(t, () => ({ ...sample(), time: now - 4_950 }));
  await exchange.state(owner);
  now += 100;
  await assert.rejects(exchange.state(owner), /快照过期/);
});

test("freshness: reject timestamp regressions per address, allow same block and other wallets", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = sample();
  const stale = { ...first, time: first.time - 1, assetPositions: [] };
  const responses = [first, stale, stale, first];
  const { exchange } = setup(t, () => responses.shift());
  await exchange.state(owner);
  now += 300;
  await assert.rejects(exchange.state("0x" + "AB".repeat(20)), /时间回退/);
  assert.deepEqual((await exchange.state("0x" + "cd".repeat(20))).positions, []);
  assert.equal((await exchange.state(owner)).positions.length, 1);
});
