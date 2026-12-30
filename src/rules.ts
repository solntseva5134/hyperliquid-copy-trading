import { Decimal } from "decimal.js";
import type { Config } from "./types.js";

// Do not round intermediate products to binary floats, or change SDK decimal globals.
export const D = Decimal.clone({ precision: 64, rounding: Decimal.ROUND_DOWN });

function positive(value: string) {
  const n = new D(value);
  if (!n.isFinite() || n.lte(0)) throw new Error("价格或限额无效");
  return n;
}

export function target(leader: string, ratio: string, cap: string, mark: string, szDecimals: number) {
  const px = positive(mark);
  const max = positive(cap);
  const raw = new D(leader).mul(ratio).toDP(szDecimals, D.ROUND_DOWN);
  const capped = raw.abs().mul(px).gt(max);
  const clipped = max.div(px).toDP(szDecimals, D.ROUND_DOWN);
  const qty = capped ? (raw.lt(0) ? clipped.neg() : clipped) : raw;
  return { size: qty.toFixed(), capped };
}

export function price(mid: string, slippage: string, buy: boolean, szDecimals: number) {
  const factor = new D(1).plus(buy ? slippage : new D(slippage).neg());
  const limit = positive(mid).mul(factor);
  // Integers are always valid. Round inward so a tick cannot widen the slippage band.
  const dp = Math.max(0, Math.min(6 - szDecimals, 4 - limit.e));
  const result = limit.toDP(dp, buy ? D.ROUND_FLOOR : D.ROUND_CEIL);
  if (result.lte(0)) throw new Error("限价低于最小价格单位");
  return result.toFixed();
}

export type Leg = { buy: boolean; size: string; reduceOnly: boolean };
export const BELOW_MINIMUM = "调仓名义价值低于 $10";

export function plan(before: string, desired: string, mark: string): { legs: Leg[]; skip?: string } {
  const a = new D(before), b = new D(desired);
  const delta = b.minus(a);
  if (delta.isZero()) return { legs: [], skip: "仓位已对齐" };
  if (!b.isZero() && delta.abs().mul(positive(mark)).lt(10)) {
    return { legs: [], skip: BELOW_MINIMUM };
  }

  const buy = delta.gt(0);
  if (a.mul(b).lt(0)) {
    // Never run the second leg until the first reports a full IOC fill.
    return { legs: [
      { buy, size: a.abs().toFixed(), reduceOnly: true },
      { buy, size: b.abs().toFixed(), reduceOnly: false }
    ] };
  }
  return { legs: [{ buy, size: delta.abs().toFixed(), reduceOnly: b.abs().lt(a.abs()) }] };
}

/** A locked coin is not managed. Unlocking it at zero must not liquidate an unrelated follower position. */
export function follow(mode: Config["mode"], initialized: boolean, locked: string[], managed: string[], live: string[]) {
  const current = new Set(live);
  const locks = new Set(mode === "new" ? (initialized ? locked.filter(c => current.has(c)) : live) : []);
  const owned = new Set(managed);
  for (const coin of current) if (!locks.has(coin)) owned.add(coin);
  return { locked: [...locks], managed: [...owned] };
}
