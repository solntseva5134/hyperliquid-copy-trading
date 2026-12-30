import { HttpTransport } from "@nktkas/hyperliquid";

// One limiter for all wallets and both SDK clients. Fail fast rather than queue
// a stale trade. Reserve capacity for position reads and risk-reducing orders.
export class LimitedHTTP extends HttpTransport {
  private readonly window: { at: number; weight: number }[] = [];

  override async request<T>(endpoint: "info" | "exchange" | "explorer", payload: unknown, signal?: AbortSignal): Promise<T> {
    const now = Date.now();
    while (this.window.length && this.window[0].at <= now - 60_000) this.window.shift();
    const type = (payload as { type?: string }).type;
    const history = type === "userFills" || type === "userFillsByTime";
    const dashboard = history || type === "openOrders" || type === "spotClearinghouseState";
    const limit = dashboard ? 1_040 : 1_180;
    // Reserve up to 2,000 fills before the response, then release the surplus.
    const weight = endpoint === "exchange" ? 1 : history ? 120 : type === "userRole" ? 60 :
      type === "clearinghouseState" || type === "spotClearinghouseState" ? 2 : 20;
    if (this.window.reduce((n, x) => n + x.weight, weight) > limit) throw Error("HL 本地请求权重预算不足，请稍后重试");
    const charge = { at: now, weight };
    this.window.push(charge);
    const result = await super.request<T>(endpoint, payload, signal);
    if (history && Array.isArray(result)) charge.weight = 20 + Math.ceil(result.length / 20);
    return result;
  }
}

/** Collapse concurrent requests without ever reusing a failed, timed-out or invalid snapshot. */
export class ReadCache {
  private entries = new Map<string, { until: number; value: Promise<unknown> }>();

  get<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (entry && entry.until > now) return entry.value as Promise<T>;
    for (const [k, v] of this.entries) if (v.until <= now) this.entries.delete(k);
    const next = { until: Infinity, value: load() };
    this.entries.set(key, next);
    next.value.then(() => { next.until = now + ttl; }, () => {
      if (this.entries.get(key) === next) this.entries.delete(key);
    });
    return next.value;
  }

  drop(key: string) { this.entries.delete(key); }
}
