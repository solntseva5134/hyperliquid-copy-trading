import {
  ApiRequestError, ExchangeClient, InfoClient, SubscriptionClient, WebSocketTransport
} from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { Decimal } from "decimal.js";
import { event, redact } from "./errors.js";
import { LimitedHTTP, ReadCache } from "./hlTransport.js";
import { mainPerp, mergeFills, readMarkets, readOrders, readState, readUSDC, type History } from "./hlData.js";
import type { Dashboard, Exchange, Network, Order, Signer } from "./types.js";

function account({ privateKey }: Signer) {
  // A library validation exception must never echo input bytes into an execution log.
  try { return privateKeyToAccount(privateKey as `0x${string}`); }
  catch { throw Error("HL 签名私钥无效"); }
}

export class Hyperliquid implements Exchange {
  private readonly transport: LimitedHTTP;
  private readonly info: InfoClient;
  private readonly cache = new ReadCache();
  private readonly lastSnapshot = new Map<string, number>();
  private readonly history = new Map<string, { at: number; rows: History }>();
  private readonly subscriptions = new Set<() => void>();
  private ws?: WebSocketTransport;

  constructor(network: Network, private readonly nonce: (signerAddress: string) => number) {
    this.transport = new LimitedHTTP({ isTestnet: network === "testnet", timeout: 4_500, fetchOptions: { redirect: "error" } });
    this.info = new InfoClient({ transport: this.transport });
  }

  async state(address: string) {
    const user = address.toLowerCase();
    const key = "state:" + user;
    const { state, time } = await this.cache.get(key, 200, async () => {
      const raw = await this.info.clearinghouseState({ user, dex: "" });
      return { state: readState(raw), time: raw.time };
    });
    // Recheck on cache hits too. Keep this window shorter than the engine's
    // 12s IOC guard; an older RPC replica must not undo a confirmed readback.
    const previous = this.lastSnapshot.get(user) ?? 0;
    if (time < previous || Math.abs(Date.now() - time) > 5_000) {
      this.cache.drop(key);
      throw Error(time < previous ? "HL 仓位快照时间回退" : "HL 仓位快照过期，请检查时钟");
    }
    this.lastSnapshot.set(user, time);
    return state;
  }

  markets() {
    return this.cache.get("markets", 4_500, async () => readMarkets(await this.info.metaAndAssetCtxs({ dex: "" })));
  }

  private async fills(user: string) {
    const at = Date.now();
    for (const [address, item] of this.history) {
      if (item.at < at - 120_000) this.history.delete(address);
    }
    const last = this.history.get(user);
    const updates = last
      ? await this.info.userFillsByTime({ user, startTime: last.at - 15_000, reversed: true })
      : await this.info.userFills({ user });
    const rows = mergeFills(last?.rows, updates);
    this.history.set(user, { at, rows });
    return [...rows.values()];
  }

  dashboard(address: string): Promise<Dashboard> {
    const user = address.toLowerCase();
    return this.cache.get("dashboard:" + user, 4_500, async () => {
      const [state, spot, orders, fills] = await Promise.all([
        this.state(user), this.info.spotClearinghouseState({ user }), this.info.openOrders({ user, dex: "" }), this.fills(user)
      ]);
      return { ...state, usdc: readUSDC(spot), orders: readOrders(orders), fills, updatedAt: Date.now() };
    });
  }

  private async authorized(signer: Signer) {
    const wallet = account(signer);
    const user = wallet.address.toLowerCase();
    const owner = signer.address.toLowerCase();
    // Check even if the entered addresses match: using an *agent's* address as the
    // follower would otherwise read zero and submit trades on its master account.
    const role = await this.cache.get("role:" + user, 45_000, () => this.info.userRole({ user }));
    if (role.role === "agent" ? role.data.user.toLowerCase() === owner :
      (role.role === "user" || role.role === "missing") && user === owner) return wallet;
    this.cache.drop("role:" + user);
    throw Error("HL 主账户与签名地址不匹配，或 API 钱包未获授权");
  }

  async verify(signer: Signer) { await this.authorized(signer); }

  private async client(signer: Signer) {
    const wallet = await this.authorized(signer);
    return new ExchangeClient({
      wallet, transport: this.transport, nonceManager: this.nonce,
      defaultExpiresAfter: () => Date.now() + 10_000
    });
  }

  async leverage(signer: Signer, asset: number, leverage: number, cross: boolean) {
    const client = await this.client(signer);
    const result = await client.updateLeverage({ asset, isCross: cross, leverage });
    if (result.status !== "ok" || result.response?.type !== "default") throw Error("HL 杠杆设置响应异常");
  }

  async order(signer: Signer, order: Order) {
    const client = await this.client(signer);
    try {
      const result = await client.order({
        orders: [{
          a: order.asset, b: order.buy, p: order.price, s: order.size, r: order.reduceOnly,
          t: { limit: { tif: "Ioc" } }, c: order.cloid
        }],
        grouping: "na"
      });
      const statuses = result.response?.data?.statuses;
      const status = statuses?.[0];
      if (result.status === "ok" && statuses?.length === 1 && status && typeof status === "object" && "filled" in status) {
        const filled = status.filled.totalSz;
        if (typeof filled === "string" && /^\d+(\.\d+)?$/.test(filled) && new Decimal(filled).lte(order.size)) return { filled };
      }
      throw Error("HL IOC 响应异常，成交状态未知");
    } catch (error) {
      if (error instanceof ApiRequestError) {
        // The SDK prefixes single-order errors; preserve the actual venue reason.
        return { filled: "0", error: redact(error.message.replace(/^order 0: /, "")) };
      }
      // Unknown result, e.g. a socket timeout: let the engine retain the pending guard.
      throw error;
    } finally {
      const user = signer.address.toLowerCase();
      this.cache.drop("state:" + user);
      this.cache.drop("dashboard:" + user);
    }
  }

  watch(address: string, onFill: (coin: string, time: number) => void) {
    const user = address.toLowerCase();
    this.ws ??= new WebSocketTransport({
      isTestnet: this.transport.isTestnet, timeout: 6_000,
      reconnect: { maxRetries: Infinity, reconnectionDelay: attempt => Math.min(30_000, 2500 * 2 ** attempt) }
    });
    const client = new SubscriptionClient({ transport: this.ws });
    const abort = new AbortController();
    let subscription: { unsubscribe(): Promise<void> } | undefined;
    let retry: NodeJS.Timeout | undefined;
    const retryLater = () => {
      if (abort.signal.aborted || retry) return;
      event("hl_ws_retry", { delayMs: 15_000 });
      retry = setTimeout(subscribe, 15_000).unref();
    };
    const subscribe = async () => {
      retry = undefined;
      try {
        // SDK reconnects and resubscribes. Historical snapshots never originate
        // an order: only fresh fills signal a new REST reconciliation.
        subscription = await client.userFills({ user }, data => {
          if (abort.signal.aborted || data.isSnapshot || !Array.isArray(data.fills)) return;
          for (const fill of data.fills) {
            if (typeof fill?.coin !== "string" || !mainPerp(fill.coin) || !Number.isSafeInteger(fill.time)) continue;
            this.cache.drop("state:" + user);
            onFill(fill.coin, fill.time);
          }
        }, { signal: abort.signal, onError: retryLater });
        if (abort.signal.aborted) await subscription.unsubscribe();
      } catch { retryLater(); }
    };
    const stop = () => {
      if (!this.subscriptions.delete(stop)) return;
      abort.abort();
      clearTimeout(retry);
      void subscription?.unsubscribe().catch(() => {});
    };
    this.subscriptions.add(stop);
    void subscribe();
    return stop;
  }

  close() {
    for (const stop of this.subscriptions) stop();
    this.ws?.close();
  }
}
