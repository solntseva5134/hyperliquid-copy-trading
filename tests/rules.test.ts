import test from "node:test";
import assert from "node:assert/strict";
import { target, price, plan, follow } from "../src/rules.js";

test("AC-03/17: signed target truncates twice toward zero, cap measured at mark", () => {
  assert.deepEqual(target("-1.2399", "0.1", "100", "20", 3), { size: "-0.123", capped: false });
  assert.deepEqual(target("0.29", "0.1", "100", "20", 3), { size: "0.029", capped: false });
  assert.deepEqual(target("-0.009", "0.1", "10", "1", 3), { size: "0", capped: false });
  assert.deepEqual(target("-120", "0.1", "100", "33", 2), { size: "-3.03", capped: true });
  assert.deepEqual(target("1", "1", "10", "10", 2), { size: "1", capped: false });
  assert.throws(() => target("1", "1", "10", "0", 2));
});

test("IOC stays within slippage and tick bounds; integer prices retain all digits", () => {
  assert.equal(price("100001", "0.01", true, 5), "101001");
  assert.equal(price("100001", "0.01", false, 5), "99001");
  assert.equal(price("1234.567", "0.01", true, 1), "1246.9");
  assert.equal(price("1234.567", "0.01", false, 1), "1222.3");
  assert.equal(price("0.01234", "0.01", true, 1), "0.01246");
  assert.equal(price("0.01234", "0.01", false, 1), "0.01222");
  assert.throws(() => price("0", "0.01", true, 1));
});

test("AC-07/08/09: close dust, reduce only, reverse in two legs, no $9.99 adjustments", () => {
  assert.equal(plan("2", "2", "100").skip, "仓位已对齐");
  assert.match(plan("1", "1.0999", "100").skip!, /10/);
  assert.deepEqual(plan("0", "0.1", "100").legs, [{ buy: true, size: "0.1", reduceOnly: false }]);
  assert.deepEqual(plan("-2", "-1", "100").legs, [{ buy: true, size: "1", reduceOnly: true }]);
  assert.deepEqual(plan("2", "1", "100").legs, [{ buy: false, size: "1", reduceOnly: true }]);
  assert.deepEqual(plan("-0.0001", "0", "100").legs, [{ buy: true, size: "0.0001", reduceOnly: true }]);
  assert.deepEqual(plan("2", "-1", "100").legs, [
    { buy: false, size: "2", reduceOnly: true }, { buy: false, size: "1", reduceOnly: false }
  ]);
});

test("AC-04/11/14: only initial live coins lock, zero unlocks without adopting user positions", () => {
  const initial = follow("new", false, [], [], ["BTC", "ETH"]);
  assert.deepEqual(initial, { locked: ["BTC", "ETH"], managed: [] });
  const added = follow("new", true, initial.locked, initial.managed, ["BTC", "SOL"]);
  assert.deepEqual(added, { locked: ["BTC"], managed: ["SOL"] });
  const reopened = follow("new", true, added.locked, added.managed, ["ETH"]);
  assert.deepEqual(reopened, { locked: [], managed: ["SOL", "ETH"] });
  assert.deepEqual(follow("sync", false, [], [], ["BTC", "ETH"]), { locked: [], managed: ["BTC", "ETH"] });
});
