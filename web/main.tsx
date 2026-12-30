import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Check, ChevronDown, CircleHelp, ListFilter, PanelsTopLeft, Pencil, Plus, RefreshCw,
  Signal, Trash2, Wallet, Waypoints,
} from "lucide-react";
import type { Overview } from "../src/types.js";
import { usePoll, type Account, type Popup } from "./api.js";
import { Address, Badge, ErrorNote, shorten, time } from "./common.js";
import { Dialog } from "./dialog.js";
import { LogsView, Setup, TaskView, WalletView } from "./panels.js";
import "./styles.css";

const views = [
  { icon: PanelsTopLeft, label: "钱包看板" },
  { icon: Waypoints, label: "跟单任务" },
  { icon: ListFilter, label: "执行日志" },
];

function WalletBar({ wallets, wallet, select, open }: {
  wallets: Account[]; wallet: Account; select: (id: string) => void; open: (type: Popup) => void;
}) {
  const editable = !wallet.task || wallet.task.status === "stopped";
  return <div className="wallet-bar">
    <div className="wallet-identity">
      <label className="selector">
        <Wallet />
        <span>{wallet.name}</span>
        <ChevronDown />
        <select aria-label="选择钱包" value={wallet.id} onChange={e => select(e.target.value)}>
          {wallets.map(w => <option key={w.id} value={w.id}>{w.name} · {shorten(w.address)}</option>)}
        </select>
      </label>
      <Address value={wallet.address}/><Badge status={wallet.task?.status}/>
    </div>
    <div className="actions" title={editable ? undefined : "请先停止跟单再编辑或删除钱包"}>
      <button className="icon-btn" aria-label="编辑钱包" title={editable ? "编辑钱包" : undefined} onClick={() => open("edit")} disabled={!editable}><Pencil /></button>
      <button className="icon-btn destructive" aria-label="删除钱包" title={editable ? "删除钱包" : undefined} onClick={() => open("delete")} disabled={!editable}><Trash2 /></button>
    </div>
  </div>;
}

function App() {
  const [view, changeView] = useState(0);
  const [selected, select] = useState("");
  const [popup, setPopup] = useState<{ type: Popup; wallet?: Account }>();
  const [refresh, setRefresh] = useState(0);
  const [message, toast] = useState("");
  const [spinning, spin] = useState(false);
  const [s, set] = usePoll<Overview>("/overview", 4000, refresh);
  const data = s.data;
  const wallet = data?.wallets.find(w => w.id === selected) || data?.wallets[0];
  const open = (type: Popup) => setPopup({ type, wallet });
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => toast(""), 3000);
    return () => clearTimeout(t);
  }, [message]);
  function done(next: Overview, id?: string) {
    set({ path: "/overview", data: next, time: Date.now() });
    setRefresh(n => n + 1);
    setPopup(undefined);
    if (id) select(id);
    if (popup?.type === "add") changeView(0);
    toast(popup?.type === "add" ? "钱包已添加" : popup?.type === "delete" ? "钱包已删除" :
      popup?.type === "task" || popup?.type === "edit" ? "已保存修改" : "任务状态已更新");
  }
  function update() {
    setRefresh(n => n + 1);
    spin(true);
    setTimeout(() => spin(false), 700);
  }
  return <>
    <header className="site-header">
      <div className="container topbar">
        <button className="brand" onClick={() => changeView(0)}><img src="/mirror.svg" alt="" />Mirror</button>
        <nav aria-label="主导航">
          {views.map(({icon: Icon,label}, i) => <button key={i} aria-current={view === i ? "page" : undefined}
            onClick={() => changeView(i)}><Icon />{label}</button>)}
        </nav>
        <div className="network">
          <span className={data?.network === "testnet" ? "test" : ""}>
            <Signal />{data ? "Hyperliquid " + (data.network === "mainnet" ? "主网" : "测试网") : s.error ? "连接失败" : "连接中"}
          </span>
          <button className="icon-btn" aria-label="配置指南" title="配置指南" onClick={() => open("help")} disabled={!data}><CircleHelp /></button>
        </div>
      </div>
    </header>
    <main className="container">
      <div className="heading">
        <h1>{views[view].label}</h1>
        <div className="tools">
          {s.time && <span className="asof">上次同步 <span className="mono">{time(s.time)}</span></span>}
          <button className="icon-btn secondary" title="刷新" aria-label="刷新" onClick={update} disabled={spinning}>
            <RefreshCw className={spinning ? "spin" : ""} />
          </button>
          {wallet && <button className="primary" onClick={() => open("add")}><Plus />添加钱包</button>}
        </div>
      </div>
      <ErrorNote error={s.error} stale={!!data}/>
      {data && <>
        {wallet && <WalletBar wallets={data.wallets} wallet={wallet} select={select} open={open} />}
        <div key={wallet ? wallet.id + wallet.address : "empty"} className="panels">
          {view === 0 ? <WalletView wallet={wallet} open={open} taskView={() => changeView(1)} refresh={refresh} />
            : !wallet ? <Setup open={open}/>
            : view === 1 ? <TaskView wallet={wallet} open={open}/>
            : <LogsView wallet={wallet} refresh={refresh}/>}
        </div>
      </>}
    </main>
    {message && <div role="status" className="toast"><Check />{message}</div>}
    {popup && data && <Dialog {...popup} network={data.network} close={() => setPopup(undefined)} done={done} />}
  </>;
}
createRoot(document.getElementById("root")!).render(<App />);
