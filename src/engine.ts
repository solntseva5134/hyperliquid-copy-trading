import { randomBytes } from "node:crypto";
import { ClientError, event, redact } from "./errors.js";
import { BELOW_MINIMUM, D, follow, plan, price, target } from "./rules.js";
import type {
  Command, Comparison, Config, Exchange, Execution, Market, Position, State, Store, Task
} from "./types.js";

export class TaskError extends ClientError {}
type Source = Execution["source"];
type Book = Map<string, Position>;
type Fills = Map<string, number>;
const POLL_MS = 4_000;
const FULL_MS = 30_000;
const SETTLE_MS = 12_000;

function message(e: unknown) {
  return e instanceof Error ? redact(e.message) : "交易所响应异常";
}

function book(state: State): Book {
  const positions: Book = new Map();
  for (const p of state.positions) {
    if (/[:/@#]/.test(p.coin)) continue; // HIP-3 and spot
    if (!p.coin || p.coin in Object.prototype || positions.has(p.coin) || !new D(p.size).isFinite()) {
      throw new Error("无效持仓快照");
    }
    if (!new D(p.size).isZero()) positions.set(p.coin, p);
  }
  return positions;
}

function taskFor(walletId: string, config: Config, updatedAt: number): Task {
  return { ...config, walletId, updatedAt, status: "stopped", comparison: [],
    managed: [], locked: [], initialized: false, guards: {}, retries: {} };
}

function failure(task: Task, coin: string, now: number, reduceOnly = false) {
  const previous = task.retries[coin];
  const count = previous?.reduceOnly === reduceOnly ? previous.count + 1 : 1;
  const delay = Math.min(300, 15 * 2 ** (count - 1));
  task.retries[coin] = { count, until: now + delay * 1000, reduceOnly };
  return delay;
}

function waitingForFill(t: Task, coin: string, actual: string, now: number) {
  const guard = t.guards[coin];
  return guard && !new D(actual).eq(guard.expected) && now - guard.at < SETTLE_MS;
}

/**
 * One in-process queue per follower. Task edits and lifecycle commands participate
 * in the same queue as fills and timers. No order sizing from a pre-queue snapshot.
 */
export class Engine {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly watchers = new Map<string, () => void>();
  private readonly pending = new Map<string, Fills>();
  private readonly reads = new Map<string, Promise<Book>>();
  private readonly checked = new Map<string, { signature: string; at: number }>();
  private timer?: ReturnType<typeof setInterval>;
  private shuttingDown = false;

  constructor(private store: Store, private exchange: Exchange, private now = Date.now) {}

  start() {
    if (this.timer || this.shuttingDown) return;
    this.timer = setInterval(() => {
      void this.poll().catch(e => event("poll_error", { reason: message(e) }));
    }, POLL_MS);
    this.timer.unref();
    this.subscribe();
    for (const t of this.active()) this.background(t.walletId, "startup");
  }

  async shutdown() {
    this.shuttingDown = true;
    clearInterval(this.timer);
    for (const off of this.watchers.values()) off();
    this.watchers.clear();
    await this.idle();
  }

  async idle() {
    while (this.queues.size) await Promise.all(this.queues.values());
  }

  private active() {
    return this.store.tasks().filter(t => t.status === "running" || t.status === "closing");
  }

  private enqueue(id: string, work: () => Promise<void>) {
    if (this.shuttingDown) return Promise.reject(new TaskError("服务正在停止", 503));
    const current = (this.queues.get(id) ?? Promise.resolve()).then(work).finally(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    const tail = current.catch(() => {});
    this.queues.set(id, tail);
    return current;
  }

  configure(id: string, config: Config) {
    return this.enqueue(id, async () => {
      const wallet = this.store.wallet(id);
      if (wallet.address.toLowerCase() === config.leader.toLowerCase()) {
        throw new TaskError("不能跟随自己的钱包");
      }
      const t = this.store.task(id) ?? taskFor(id, config, this.now());
      if (t.status === "closing") throw new TaskError("平仓中，请稍后修改", 409);
      if (t.status !== "stopped" && (t.leader !== config.leader || t.mode !== config.mode)) {
        throw new TaskError("切换 leader 或模式前请先停止任务", 409);
      }
      if (t.status === "stopped") {
        this.store.save({ ...taskFor(id, config, this.now()), guards: t.guards });
        return;
      }
      Object.assign(t, config, { updatedAt: this.now() });
      this.store.save(t);
      if (t.status === "running") await this.reconcile(t, "config");
    });
  }

  command(id: string, command: Command) {
    return this.enqueue(id, async () => {
      this.store.wallet(id);
      const t = this.store.task(id);
      if (!t) throw new TaskError("请先配置跟单参数");
      if (command === "start" && t.status === "stopped") {
        Object.assign(t, { status: "running", initialized: false, managed: [], locked: [], comparison: [], retries: {} });
      } else if (command === "resume" && t.status === "paused") {
        t.status = "running";
      } else if (command === "pause" && t.status === "running") {
        t.status = "paused";
      } else if (command === "stop" && t.status !== "stopped") {
        t.status = "stopped";
      } else if (command === "close" && (t.status === "running" || t.status === "paused")) {
        t.status = "closing";
        t.retries = {}; // manual instruction to flatten overrides prior opening failures
      } else {
        throw new TaskError("当前任务状态不允许此操作，请刷新", 409);
      }
      t.updatedAt = this.now();
      this.checked.delete(id);
      this.store.save(t);
      this.subscribe();
      if (t.status === "running" || t.status === "closing") {
        await this.reconcile(t, t.status === "closing" ? "stop" : "startup");
      }
    });
  }

  private subscribe() {
    if (!this.timer || this.shuttingDown) return;
    const leaders = new Set(this.active().filter(t => t.status === "running").map(t => t.leader));
    for (const [leader, off] of this.watchers) {
      if (!leaders.has(leader)) { off(); this.watchers.delete(leader); }
    }
    for (const leader of leaders) {
      if (this.watchers.has(leader)) continue;
      try {
        this.watchers.set(leader, this.exchange.watch(leader, (coin, time) => {
          if (this.shuttingDown || /[:/@#]/.test(coin)) return;
          for (const t of this.active()) {
            if (t.status !== "running" || t.leader !== leader) continue;
            // One trailing run per follower; keep the oldest timestamp per burst.
            const fills = this.pending.get(t.walletId);
            if (fills) fills.set(coin, Math.min(time, fills.get(coin) ?? time));
            else {
              this.pending.set(t.walletId, new Map([[coin, time]]));
              this.background(t.walletId, "fill", leader);
            }
          }
        }));
      } catch (e) {
        event("watch_error", { reason: message(e) }); // polling remains active
      }
    }
  }

  private background(id: string, source: Source, leader?: string) {
    return this.enqueue(id, async () => {
      const fills = source === "fill" ? this.pending.get(id) : undefined;
      if (fills) this.pending.delete(id);
      const t = this.store.task(id);
      if (!t || this.shuttingDown) return;
      if (leader && (t.leader !== leader || t.status !== "running")) return;
      if (t.status === "running" || t.status === "closing") await this.reconcile(t, source, fills);
    }).catch(e => event("engine_error", { walletId: id, reason: message(e) }));
  }

  async poll() {
    if (this.shuttingDown) return;
    await Promise.all(this.active()
      .filter(t => !this.queues.has(t.walletId))
      .map(t => this.background(t.walletId, "timer")));
  }

  private leaderState(address: string) {
    const pending = this.reads.get(address);
    if (pending) return pending;
    const read = this.exchange.state(address).then(book).finally(() => this.reads.delete(address));
    this.reads.set(address, read);
    return read;
  }

  private async reconcile(t: Task, source: Source, fills?: Fills) {
    const id = t.walletId;
    const closing = t.status === "closing";
    if (closing) source = "stop";
    try {
      const wallet = this.store.wallet(id);
      // A failed read never enters the normal target calculation as a zero book.
      // Explicit "stop & close" needs only the previously persisted managed set.
      const leaders: Book = closing ? new Map() : await this.leaderState(t.leader);
      const signature = JSON.stringify([...leaders].map(([coin, p]) => [coin, p.size]).sort());
      const last = this.checked.get(id);
      if (source === "timer" && last) {
        if (last.signature !== signature) source = "fill"; // WS fallback, no invented fill timestamp
        else if (this.now() - last.at < FULL_MS && !Object.keys(t.guards).length
          && !Object.values(t.retries).some(retry => retry.until <= this.now())) return;
      }

      const previousLocks = t.locked;
      if (!closing) {
        Object.assign(t, follow(t.mode, t.initialized, t.locked, t.managed, [...leaders.keys()]));
        for (const [coin, guard] of Object.entries(t.guards)) {
          if (!t.managed.includes(coin) && this.now() - guard.at >= SETTLE_MS) delete t.guards[coin];
        }
        t.initialized = true;
        this.store.save(t); // capture initial locks even if the follower read fails
      }
      let followers: Book;
      let markets: Record<string, Market>;
      if (closing) {
        // A closed, delisted contract may never have another mid. Only fetch
        // markets when an actual managed position still needs a closing order.
        followers = t.managed.length ? book(await this.exchange.state(wallet.address)) : new Map();
        markets = t.managed.some(coin => followers.has(coin)) ? await this.exchange.markets() : {};
      } else {
        [followers, markets] = await Promise.all([
          this.exchange.state(wallet.address).then(book), this.exchange.markets()
        ]);
      }
      const coins = new Set([...t.managed, ...(closing ? [] : [...t.locked, ...previousLocks])]);
      const rows: Comparison[] = [];
      let flat = true;
      for (const coin of coins) {
        const leader = leaders.get(coin), follower = followers.get(coin);
        const actual = follower?.size ?? "0";
        try {
          if (closing && !follower) {
            rows.push({ coin, actual, leader: "0", target: "0", delta: "0", locked: false, capped: false });
            const waiting = waitingForFill(t, coin, actual, this.now());
            if (waiting) flat = false;
            else {
              delete t.guards[coin];
              delete t.retries[coin];
            }
            this.note(t, source, waiting ? "等待前一笔 IOC 仓位回写" : "仓位已归零", "skipped", coin, actual, "0");
            continue;
          }
          const market = markets[coin];
          if (!market || market.asset >= 10_000) throw new Error("缺少主永续市场数据");
          const locked = t.locked.includes(coin);
          const desired = target(locked ? "0" : leader?.size ?? "0",
            t.ratio, t.maxNotional, market.mark, market.szDecimals);
          const row: Comparison = {
            coin, actual, locked, leader: leader?.size ?? "0", target: desired.size,
            capped: desired.capped, delta: new D(desired.size).minus(actual).toFixed()
          };
          rows.push(row);
          await this.adjust(t, row, market, leader, follower, source, fills?.get(coin));
          if (!new D(row.actual).isZero() || (t.guards[coin] && t.guards[coin].expected !== "0")) flat = false;
        } catch (error) {
          flat = false;
          this.note(t, source, message(error), "failed", coin, actual);
        }
      }
      if (!coins.size) this.note(t, source, "暂无跟随币种");
      if (closing && flat) t.status = "stopped";
      t.comparison = rows;
      t.updatedAt = this.now();
      this.store.save(t);
      this.checked.set(id, { signature, at: this.now() });
    } catch (e) {
      this.checked.delete(id);
      this.note(t, source, "本轮已跳过：" + message(e), "failed");
    }
  }

  private note(t: Task, source: Source, reason: string, result: Execution["result"] = "skipped",
               coin = "—", before = "—", target = "—") {
    this.store.log({ walletId: t.walletId, time: this.now(), source, coin, before, target,
      side: null, size: "0", result, reason, latency: null });
  }

  private async adjust(t: Task, row: Comparison, m: Market, leader: Position | undefined,
                       follower: Position | undefined, source: Source, fillTime?: number) {
    const {coin, target: desired} = row;
    const entry: Execution = {
      walletId: t.walletId, coin, source, before: row.actual, target: desired,
      time: this.now(), side: null, size: "0", result: "skipped", reason: "", latency: null
    };
    const log = (reason: string, result: Execution["result"] = "skipped") =>
      this.store.log({ ...entry, result, reason: row.capped ? "目标已按上限截断；" + reason : reason });

    if (row.locked) return log("启动时已有仓位，锁定中");
    if (!t.managed.includes(coin)) return log("leader 已归零，解除锁定");
    if (waitingForFill(t, coin, row.actual, this.now())) {
      return log("等待前一笔 IOC 仓位回写");
    }
    delete t.guards[coin];
    const retry = t.retries[coin];
    const {legs, skip} = plan(row.actual, desired, m.mark);
    const capExceeded = follower && leader && follower.leverage > t.maxLeverage && !new D(desired).isZero();
    // A margin rejection while adding exposure must not block a later reduction.
    const riskOff = legs[0]?.reduceOnly && retry?.reduceOnly === false;
    if (retry && this.now() < retry.until && !riskOff && (legs.length || capExceeded)) {
      return log("退避中，" + Math.ceil((retry.until - this.now()) / 1000) + " 秒后重试");
    }
    if (skip) {
      if (!capExceeded) delete t.retries[coin];
      log(skip);
    }

    for (const leg of legs) {
      entry.before = row.actual;
      entry.side = leg.buy ? "buy" : "sell";
      entry.size = leg.size;
      entry.reduceOnly = leg.reduceOnly;
      entry.time = this.now();
      entry.latency = null;
      delete entry.cloid;
      if (!leg.reduceOnly && new D(leg.size).mul(m.mark).lt(10)) return log(BELOW_MINIMUM);

      try {
        const signer = this.store.signer(t.walletId);
        const limit = price(m.mid, t.slippage, leg.buy, m.szDecimals);
        if (!leg.reduceOnly) {
          if (!leader) throw new Error("缺少 leader 杠杆参数");
          const leverage = Math.min(leader.leverage, t.maxLeverage, m.maxLeverage);
          if (new D(row.actual).isZero() || follower?.leverage !== leverage || follower.cross !== leader.cross) {
            await this.exchange.leverage(signer, m.asset, leverage, leader.cross);
          }
        }
        const cloid = entry.cloid = "0x" + randomBytes(16).toString("hex");
        const after = (qty: string) => new D(entry.before).plus(leg.buy ? qty : new D(qty).neg()).toFixed();
        // Fence the possible fill durably BEFORE submitting. Never blindly replay
        // a timed-out request; reconcile the venue's position after the cooldown.
        const previous = t.guards[coin];
        t.guards[coin] = { cloid, at: this.now(), before: entry.before, expected: after(leg.size) };
        this.store.save(t);
        entry.time = this.now();
        entry.latency = fillTime === undefined ? null : Math.max(0, entry.time - fillTime);
        const result = await this.exchange.order(signer, { ...leg, asset: m.asset, price: limit, cloid });
        const filled = new D(result.filled);
        if (!filled.isFinite() || filled.lt(0) || filled.gt(leg.size)) throw new Error("IOC 成交数量异常");
        if (filled.isZero()) {
          if (previous) t.guards[coin] = previous;
          else delete t.guards[coin];
          throw new Error(result.error || "IOC 未成交");
        }
        delete t.retries[coin];
        row.actual = after(result.filled);
        row.delta = new D(desired).minus(row.actual).toFixed();
        t.guards[coin].expected = row.actual;
        t.guards[coin].at = this.now();
        this.store.save(t);
        if (filled.lt(leg.size)) return log("IOC 部分成交 " + filled.toFixed(), "partial");
        log("IOC 成交", "filled");
      } catch (error) {
        const delay = failure(t, coin, this.now(), leg.reduceOnly);
        this.store.save(t);
        return log(message(error) + "；退避 " + delay + " 秒", "failed");
      }
    }
    // Apply a tightened cap on an existing position, even if no quantity change
    // was necessary. Never place this margin-dependent step before a reduction.
    if (capExceeded && leader && legs.every(leg => leg.reduceOnly)) {
      try {
        const leverage = Math.min(leader.leverage, t.maxLeverage, m.maxLeverage);
        await this.exchange.leverage(this.store.signer(t.walletId), m.asset, leverage, leader.cross);
        delete t.retries[coin];
        this.note(t, source, "杠杆已限制为 " + leverage + "×，无需额外下单", "skipped", coin, row.actual);
      } catch (error) {
        const delay = failure(t, coin, this.now());
        this.note(t, source, message(error) + "；退避 " + delay + " 秒", "failed", coin, row.actual);
      }
    }
  }
}
