import { Decimal } from "decimal.js";
import { z } from "zod";
import type { Fill, Market, OpenOrder, State } from "./types.js";

// SDK response types are compile-time only. Reject a broken snapshot as a whole:
// dropping a single malformed position could turn it into a false close signal.
const decimal = z.string().regex(/^-?\d+(\.\d+)?$/);
const amount = z.string().regex(/^\d+(\.\d+)?$/);
const symbol = z.string().min(1).max(128).regex(/^\S+$/);
const timestamp = z.number().int().nonnegative();
const side = z.enum(["A", "B"]).transform(s => s === "B" ? "buy" as const : "sell" as const);

export function mainPerp(coin: string): boolean {
  // @index, TOKEN/USDC, #outcome, and dex:COIN are not main perps.
  return !!coin && !/[@/#:\s]/.test(coin);
}

const stateSchema = z.object({
  time: timestamp,
  withdrawable: decimal,
  marginSummary: z.object({ accountValue: decimal, totalMarginUsed: amount }),
  assetPositions: z.array(z.object({
    type: z.literal("oneWay"),
    position: z.object({
      coin: symbol, szi: decimal, entryPx: amount, positionValue: amount, unrealizedPnl: decimal,
      liquidationPx: amount.nullable(),
      leverage: z.object({ type: z.enum(["isolated", "cross"]), value: z.number().int().positive() })
    })
  }))
});

export function readState(input: unknown): State {
  const parsed = stateSchema.safeParse(input);
  if (!parsed.success) throw Error("HL 仓位响应格式异常");
  const { marginSummary, withdrawable, assetPositions } = parsed.data;
  const seen = new Set<string>();
  const positions = [];
  for (const { position: p } of assetPositions) {
    if (!mainPerp(p.coin)) continue;
    if (seen.has(p.coin)) throw Error("HL 仓位响应币种重复");
    seen.add(p.coin);
    const size = new Decimal(p.szi);
    if (size.isZero()) continue;
    // positionValue is mark-based and belongs to the same account snapshot.
    positions.push({
      coin: p.coin, size: p.szi, entry: p.entryPx, mark: new Decimal(p.positionValue).div(size.abs()).toFixed(),
      notional: p.positionValue, pnl: p.unrealizedPnl, leverage: p.leverage.value,
      cross: p.leverage.type === "cross", liquidation: p.liquidationPx
    });
  }
  return { positions, value: marginSummary.accountValue, margin: marginSummary.totalMarginUsed, withdrawable };
}

const marketSchema = z.tuple([
  z.object({ universe: z.array(z.object({
    name: symbol, szDecimals: z.number().int().min(0).max(6),
    maxLeverage: z.number().int().positive(), isDelisted: z.boolean().optional()
  })).min(1) }),
  z.array(z.object({ markPx: amount, midPx: amount.nullable() }))
]);

export function readMarkets(input: unknown): Record<string, Market> {
  const parsed = marketSchema.safeParse(input);
  if (!parsed.success) throw Error("HL 市场响应格式异常");
  const [{ universe }, contexts] = parsed.data;
  if (universe.length !== contexts.length) throw Error("HL 市场元数据与价格数量不匹配");
  const markets: Record<string, Market> = Object.create(null);
  universe.forEach(({ name: coin, szDecimals, maxLeverage, isDelisted }, asset) => {
    const { markPx: mark, midPx: mid } = contexts[asset];
    if (isDelisted || !mainPerp(coin) || !mid || Number(mid) <= 0 || Number(mark) <= 0) return;
    if (markets[coin]) throw Error("HL 市场响应币种重复");
    // The exchange asset id is the index BEFORE excluding suspended markets.
    markets[coin] = { coin, asset, szDecimals, maxLeverage, mark, mid };
  });
  return markets;
}

const openOrders = z.array(z.object({
  coin: symbol, side, limitPx: amount, sz: amount, timestamp
}));

export function readOrders(input: unknown): OpenOrder[] {
  return openOrders.parse(input).filter(o => mainPerp(o.coin)).map(o => ({
    coin: o.coin, side: o.side, price: o.limitPx, size: o.sz, time: o.timestamp
  }));
}

const fills = z.array(z.object({
  coin: symbol, side, px: amount, sz: amount, time: timestamp, closedPnl: decimal, fee: decimal,
  feeToken: symbol, dir: z.string(), tid: z.number().int(), oid: z.number().int().optional()
}));

export type History = Map<string, Fill>;

// userFillsByTime has an inclusive startTime. Merge the overlap by fill, not by
// timestamp alone: several partial fills may have the same millisecond.
export function mergeFills(previous: History | undefined, input: unknown): History {
  const entries: History = new Map(previous);
  for (const f of fills.parse(input)) {
    if (!mainPerp(f.coin)) continue;
    entries.set([f.coin, f.time, f.oid, f.tid, f.side].join("/"), {
      coin: f.coin, side: f.side, time: f.time, price: f.px, size: f.sz, fee: f.fee,
      feeToken: f.feeToken, pnl: f.closedPnl, dir: f.dir
    });
  }
  return new Map([...entries].sort((a, b) => b[1].time - a[1].time).slice(0, 2_000));
}

export function readUSDC(input: unknown): string {
  const { balances } = z.object({ balances: z.array(z.object({ coin: symbol, total: decimal })) }).parse(input);
  return balances.find(b => b.coin === "USDC")?.total ?? "0";
}
