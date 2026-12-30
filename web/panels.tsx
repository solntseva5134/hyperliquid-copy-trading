import React, { useState } from "react";
import { ArrowRight, ArrowUpRight, CandlestickChart, ChevronRight, CircleDollarSign, FileClock, Landmark, LockKeyhole, Pause, Play, Plus, Settings2, Square, Wallet } from "lucide-react";
import type { Dashboard, Execution } from "../src/types.js";
import { usePoll, type Account, type Popup } from "./api.js";
import { Address, DateCell, ErrorNote, Pagination, Signed, Table, fmt, percent, time } from "./common.js";

type Props = { wallet: Account; open: (type: Popup) => void; refresh: number };
const dir = (buy: boolean, position = false) => <span className={"tag " + (buy ? "long" : "short")}>
  {position ? buy ? "多" : "空" : buy ? "买入" : "卖出"}
</span>;
const coin = (name: string) => <strong>{name}</strong>;

export function Setup({ open }: Pick<Props, "open">) {
  return <section className="card hero">
    <div>
      <div className="eyebrow"><span />HYPERLIQUID PERPS</div>
      <h2>添加你的第一个跟单钱包</h2>
      <p>连接 Hyperliquid 账户，按比例跟随交易员的永续合约仓位。</p>
      <div className="actions">
        <button className="primary" onClick={() => open("add")}><Plus />添加钱包</button>
        <button className="text-link" onClick={() => open("help")}>查看配置指南<ChevronRight /></button>
      </div>
    </div>
    <img src="/signal.svg" alt="" />
  </section>;
}

export function WalletView({ wallet, open, refresh, taskView }: Omit<Props, "wallet"> & {
  wallet?: Account; taskView: () => void;
}) {
  const [tab, setTab] = useState(0);
  const [page, setPage] = useState(1);
  const [s] = usePoll<Dashboard>(wallet ? "/wallets/" + wallet.id + "/dashboard" : "", 6000, refresh);
  const d = wallet ? s.data : undefined;
  const totals = [
    { icon: CircleDollarSign, label: "账户总价值", value: d?.value },
    { icon: ArrowUpRight, label: "可提现", value: d?.withdrawable },
    { icon: Landmark, label: "已用保证金", value: d?.margin },
    { icon: Wallet, label: "现货 USDC", value: d?.usdc },
  ];
  const limit = 15;
  const pages = Math.max(1, Math.ceil((d?.fills.length || 0) / limit));
  const current = Math.min(page, pages);
  const tabs = ["当前仓位", "当前挂单", "成交历史"];
  const counts = [d?.positions.length, d?.orders.length, d?.fills.length];
  const columns = [
    ["币种", "方向", "数量", "开仓均价", "标记价", "名义价值 ($)", "未实现盈亏 ($)", "杠杆", "强平价"],
    ["币种", "方向", "价格", "数量", "下单时间"],
    ["成交时间", "币种", "方向", "价格", "数量", "手续费", "已实现盈亏 ($)"],
  ];
  const rows = tab === 0 ? d?.positions.map(p => [
    coin(p.coin), dir(!p.size.startsWith("-"), true), fmt(p.size.replace(/^-/,"")), fmt(p.entry),
    fmt(p.mark), fmt(p.notional), <Signed value={p.pnl} />, (p.cross ? "全仓 " : "逐仓 ") + p.leverage + "×",
    p.liquidation === null ? "—" : fmt(p.liquidation),
  ]) : tab === 1 ? d?.orders.map(o => [
    coin(o.coin), dir(o.side === "buy"), fmt(o.price), fmt(o.size), <DateCell value={o.time} />,
  ]) : d?.fills.slice((current - 1) * limit, current * limit).map(f => [
    <DateCell value={f.time} />, coin(f.coin), <span title={f.dir}>{dir(f.side === "buy")}</span>,
    fmt(f.price), fmt(f.size), fmt(f.fee) + " " + (f.feeToken || "USDC"), <Signed value={f.pnl} />,
  ]);
  return <>
    {!wallet ? <Setup open={open} /> : <>
      <ErrorNote error={s.error} stale={!!d} />
      <section className="card">
        <div className="card-title">
          <h2>账户余额</h2>
          <button className="text-link" onClick={taskView}>{wallet.task ? "查看跟单任务" : "配置跟单任务"}<ArrowRight /></button>
        </div>
        <div className="metrics">
          {totals.map(item => <div key={item.label}>
            <div><item.icon />{item.label}</div>
            <strong title={item.value}>{item.value !== undefined ? (item.label === "现货 USDC" ? "" : "$") + fmt(item.value, 2) : "—"}</strong>
          </div>)}
        </div>
      </section>
    </>}
    <section className="card records">
      <div className="tabs-row">
        <div className="tabs">
          {tabs.map((name,i) => <button key={name} aria-pressed={i === tab} onClick={() => { setTab(i); setPage(1); }}>
            {name}{i !== 2 && <small>{counts[i] ?? (wallet ? "–" : 0)}</small>}
          </button>)}
        </div>
        {d && <span className="asof">{time(d.updatedAt)} 更新</span>}
      </div>
      <Table columns={columns[tab]} rows={rows} loading={!!wallet && !d && !s.error}
        empty={!wallet ? "添加钱包后查看" + tabs[tab] : s.error && !d ? "数据暂不可用" : ["暂无仓位", "暂无挂单", "暂无成交记录"][tab]} />
      {tab === 2 && d && <Pagination limit={limit} total={d.fills.length} page={current} set={setPage} />}
    </section>
  </>;
}

export function TaskView({ wallet, open }: Pick<Props, "wallet" | "open">) {
  const task = wallet.task;
  if (!task) return <section className="card no-task">
    <CandlestickChart />
    <h2>还没有跟单任务</h2>
    <p>为此钱包选择一个 Leader，设置跟单比例和风险上限。</p>
    <button className="primary" onClick={() => open("task")}><Plus />配置跟单任务</button>
  </section>;
  const {status} = task;
  return <>
    {task.pendingBaseline && <div role="status" className="error-note">等待首次成功读取 Leader 仓位。{task.mode === "new" && "只跟新单从首次成功读取时开始锁定已有仓位。"}</div>}
    <section className="card">
      <div className="card-title task-title">
        <div><h2>Leader 地址</h2><Address value={task.leader} full /></div>
        <div className="actions">
          {status !== "closing" && <button className="secondary" onClick={() => open("task")}><Settings2 />编辑参数</button>}
          {status !== "stopped" && <button className="danger-outline" onClick={() => open("stop")}><Square />{status === "closing" ? "取消平仓" : "停止"}</button>}
          {status === "running" && <button className="secondary" onClick={() => open("pause")}><Pause />暂停</button>}
          {status === "stopped" && <button className="primary" onClick={() => open("start")}><Play />启动跟单</button>}
          {status === "paused" && <button className="primary" onClick={() => open("resume")}><Play />恢复跟单</button>}
        </div>
      </div>
      <div className="metrics parameters">
        <div><div>跟单模式</div><strong>{task.mode === "sync" ? "仓位同步" : "只跟新单"}</strong></div>
        <div><div>跟单比例</div><strong title={task.ratio}>{percent(task.ratio)}%</strong></div>
        <div><div>单币种上限</div><strong>${fmt(task.maxNotional)}</strong></div>
        <div><div>最大杠杆</div><strong>{task.maxLeverage}×</strong></div>
        <div><div>最大滑点</div><strong>{percent(task.slippage)}%</strong></div>
      </div>
    </section>
    <section className="card records">
      <div className="card-title">
        <h2>跟单对比</h2>
        {!!task.updatedAt && <span className="asof">任务更新 <DateCell value={task.updatedAt}/></span>}
      </div>
      <Table columns={["币种", "Leader 仓位", "目标仓位", "实际仓位", "偏差（目标 − 实际）", "锁定状态"]}
        empty={status === "stopped" ? "启动跟单后查看仓位对比" : "暂无跟随币种"}
        rows={task.comparison.map(c => [
          coin(c.coin), <Signed value={c.leader} />,
          <>{c.capped && <span className="tag warning">已截断</span>} <Signed value={c.target} /></>,
          <Signed value={c.actual} />, <Signed value={c.delta} />,
          c.locked ? <span className="tag warning" title="Leader 仓位归零后自动解锁"><LockKeyhole />锁定</span> : "未锁定",
        ])}/>
    </section>
  </>;
}

const source = { fill: "Leader 成交", timer: "定时对账", config: "参数变更", startup: "启动恢复", stop: "停止平仓" };
const result = { filled: "成交", partial: "部分成交", failed: "失败", skipped: "跳过" };
export function LogsView({ wallet, refresh }: Pick<Props, "wallet" | "refresh">) {
  const [page, setPage] = useState(1);
  const limit = 30;
  const [{data,error}] = usePoll<{ items: Execution[]; total: number }>(
    "/wallets/" + wallet.id + "/logs?page=" + page + "&limit=" + limit, 4000, refresh);
  return <>
    <ErrorNote error={error} stale={!!data} />
    <section className="card records">
      <div className="card-title"><h2><FileClock />调仓记录</h2><span className="asof">时间按本地时区显示</span></div>
      <Table columns={["触发时间", "来源", "币种", "调仓前", "目标", "下单方向 / 数量", "结果", "说明", "延迟"]}
        empty={error ? "读取失败" : "暂无执行记录"} loading={!error && !data}
        rows={data?.items.map(e => [
          <DateCell value={e.time} />, source[e.source], coin(e.coin), fmt(e.before), fmt(e.target),
          e.side ? <span title={e.cloid}>{dir(e.side === "buy")} {fmt(e.size)}{e.reduceOnly && " · 只减仓"}</span> : "—",
          <span className={"tag " + e.result}>{result[e.result]}</span>, <div className="reason">{e.reason || "—"}</div>,
          e.latency == null ? "—" : e.latency + " ms",
        ])}/>
      {data && <Pagination set={setPage} total={data.total} page={page} limit={limit} />}
    </section>
  </>;
}
