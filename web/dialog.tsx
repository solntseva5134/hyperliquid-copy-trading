import React, { useEffect, useRef, useState, type FormEvent } from "react";
import { Decimal } from "decimal.js";
import { ArrowUpRight, LoaderCircle, ShieldCheck, X } from "lucide-react";
import type { Command, Config, Network, Overview, PublicTask } from "../src/types.js";
import { api, type Account, type Popup } from "./api.js";
import { Address, ErrorNote, fmt, percent } from "./common.js";

const networkName = (n: Network) => n === "mainnet" ? "主网" : "测试网";
const addressPattern = "0x[0-9a-fA-F]{40}";

function ApiLink({ network }: { network: Network }) {
  const host = network === "mainnet" ? "app.hyperliquid.xyz" : "app.hyperliquid-testnet.xyz";
  return <a className="text-link" href={"https://" + host + "/API"} target="_blank" rel="noopener noreferrer">
    打开{networkName(network)} API 页面<ArrowUpRight />
  </a>;
}

function Guide({ network }: { network: Network }) {
  return <ol className="guide">
    <li><b>为主账户授权 API 钱包</b><p>登录 Hyperliquid，生成并授权独立的 API 钱包。每个跟单钱包使用单独的签名密钥。</p><ApiLink network={network} /></li>
    <li><b>添加跟单钱包</b><p>填写主账户地址和对应的 API 钱包私钥。余额和仓位按主账户查询，API 钱包用于签名。</p></li>
    <li><b>配置并启动跟单任务</b><p>填写 Leader 地址、模式和风险参数，核对后手动启动。系统仅跟随主永续市场，手动改动跟随仓位后会自动调回目标。</p></li>
  </ol>;
}

function WalletFields({ wallet, network, secret }: {
  wallet?: Account; network: Network; secret: React.RefObject<HTMLInputElement | null>;
}) {
  const [address, setAddress] = useState(wallet?.address || "");
  const changed = !!wallet && wallet.address.toLowerCase() !== address.trim().toLowerCase();
  return <>
    <label>钱包名称<input name="name" required maxLength={40} placeholder="例如：钱包 A" defaultValue={wallet?.name} /></label>
    <label>主账户地址<input name="address" className="mono" required spellCheck="false" pattern={addressPattern}
      value={address} onChange={e => setAddress(e.target.value)} placeholder="0x…" title="0x 开头的 42 位地址" /></label>
    {changed && <label className="consent"><input type="checkbox" required />确认更换地址，并清空此钱包的跟单任务和执行日志。</label>}
    <label>签名私钥<input type="password" autoComplete="new-password" spellCheck="false" ref={secret}
      required={!wallet || changed} placeholder={wallet && !changed ? "留空保留原私钥" : "建议使用已授权的 API 钱包私钥"} /></label>
    <div className="sub-info"><ShieldCheck />私钥加密保存，不会再次显示。</div>
    <ApiLink network={network} />
    {wallet && <div className="minor">当前签名地址 <Address value={wallet.signer} full /></div>}
  </>;
}

function TaskFields({ task }: { task?: PublicTask | null }) {
  const fixed = !!task && task.status !== "stopped";
  return <>
    <label>Leader 地址<input name="leader" className="mono" required spellCheck="false" pattern={addressPattern}
      defaultValue={task?.leader} readOnly={fixed} placeholder="0x…" title="0x 开头的 42 位地址" /></label>
    <fieldset>
      <legend>跟单模式</legend>
      <div className="choice-row">
        <label><input type="radio" name="mode" value="sync" disabled={fixed} defaultChecked={!task || task.mode === "sync"}/>
          <span>仓位同步<small>立即复制已有仓位</small></span></label>
        <label><input type="radio" name="mode" value="new" disabled={fixed} defaultChecked={task?.mode === "new"}/>
          <span>只跟新单<small>已有仓位归零后跟随</small></span></label>
      </div>
    </fieldset>
    {fixed && <div className="minor">更换 Leader 或跟单模式前，请先停止跟单。</div>}
    <div className="form-grid">
      <label>跟单比例（0.1 = 10%）<input name="ratio" type="number" min="0.0000000000000001" max="100" step="any" required defaultValue={task?.ratio || "0.1"} /></label>
      <label>单币种上限（USD）<input name="maxNotional" type="number" min="0.0000000000000001" max="1000000000000" step="any" required defaultValue={task?.maxNotional || "100"} /></label>
      <label>最大杠杆（倍）<input name="maxLeverage" type="number" min="1" max="100" step="1" required defaultValue={task?.maxLeverage || 3} /></label>
      <label>最大滑点（%）<input name="slippage" type="number" min="0.00000000000001" max="20" step="any" required defaultValue={task ? percent(task.slippage) : "1"} /></label>
    </div>
    {task?.status === "running" && <label className="consent"><input type="checkbox" required />我已核对新参数，确认保存后将立即重新对账，可能触发交易。</label>}
  </>;
}

const titles: Record<Popup,string> = {
  add: "添加钱包", edit: "编辑钱包", delete: "删除钱包", help: "配置指南", task: "配置跟单任务",
  start: "启动跟单", pause: "暂停跟单", resume: "恢复跟单", stop: "停止跟单",
};

type Props = {
  type: Popup; wallet?: Account; network: Network;
  close: () => void;
  done: (data: Overview, selected?: string) => void;
};

export function Dialog({ type, wallet, network, close, done }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [closeAll, setCloseAll] = useState(false);
  const task = wallet?.task;
  const closing = task?.status === "closing";
  const isWallet = type === "add" || type === "edit";
  const title = type === "stop" && closing ? "取消平仓" : type === "task" && task ? "编辑参数" : titles[type];
  const submitLabel = isWallet ? "保存钱包" : type === "task" ? (task?.status === "running" ? "保存并调仓" : "保存配置")
    : type === "help" ? "知道了" : "确认" + (closeAll ? "停止并平仓" : title);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (type === "help") return close();
    setError("");
    setBusy(true);
    const fields = new FormData(event.currentTarget);
    const get = (key: string) => String(fields.get(key) ?? "").trim();
    const base = "/wallets/" + wallet?.id;
    function send(path: string, method: string, body: unknown) {
      return api<Overview>(path, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
    }
    try {
      if (isWallet) {
        const privateKey = secret.current!.value.trim() || undefined;
        secret.current!.value = "";
        const address = get("address").toLowerCase();
        const data = await send(type === "add" ? "/wallets" : base, type === "add" ? "POST" : "PUT", {
          name: get("name"), address, privateKey,
        });
        done(data, data.wallets.find(w => w.address.toLowerCase() === address)?.id);
      } else if (type === "delete") {
        done(await send(base, "DELETE", {}));
      } else if (type === "task") {
        const config: Config = {
          leader: get("leader"), mode: (get("mode") || task?.mode) as Config["mode"],
          ratio: new Decimal(get("ratio")).toFixed(), maxNotional: new Decimal(get("maxNotional")).toFixed(),
          maxLeverage: Number(get("maxLeverage")), slippage: new Decimal(get("slippage")).div(100).toFixed(),
        };
        done(await send(base + "/task", "PUT", config));
      } else {
        const command: Command = closeAll ? "close" : type;
        done(await send(base + "/command", "POST", { command }));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败，请重试");
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="dialog-title" onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={submit} autoComplete="off">
      <header><h2 id="dialog-title">{title}</h2>
        <button type="button" aria-label="关闭" className="icon-btn" onClick={close} disabled={busy}><X /></button>
      </header>
      <div className="dialog-body">
        <div className="minor">Hyperliquid {networkName(network)}
          {wallet && type !== "add" && type !== "help" && <> · {wallet.name} <Address value={wallet.address} /></>}
        </div>
        {type === "help" && <Guide network={network}/>}
        {isWallet && <WalletFields wallet={type === "edit" ? wallet : undefined} network={network} secret={secret} />}
        {type === "task" && <TaskFields task={task} />}
        {type === "delete" && <p>此操作将删除该钱包的本地签名密钥、任务与执行日志，不会平仓，也不会撤销 Hyperliquid 上的授权。确认删除？</p>}
        {(type === "start" || type === "resume") && task && <>
          <div className="minor">Leader <Address value={task.leader} full /></div>
          <p>{task.mode === "sync" ? "仓位同步" : "只跟新单"} · 跟单比例 {percent(task.ratio)}% · 单币种上限 ${fmt(task.maxNotional)} · 最大杠杆 {task.maxLeverage}× · 最大滑点 {percent(task.slippage)}%</p>
          <p className="warn">{network === "mainnet" ? "主网将使用真实资金交易。" : "当前为测试网。"}确认后将立即对账，可能自动开仓、减仓或平仓。跟随币种上的手动操作也会被调回目标。</p>
        </>}
        {type === "pause" && <p>暂停后停止跟单，不会主动平仓。恢复时将按最新仓位重新对账。</p>}
        {type === "stop" && (closing ? <p>取消后不再重试平仓，剩余仓位需自行处理。</p> : <>
          <div className="choice-row">
            <label><input name="stop" type="radio" checked={!closeAll} onChange={() => setCloseAll(false)} />保留仓位</label>
            <label><input name="stop" type="radio" checked={closeAll} onChange={() => setCloseAll(true)} />平掉跟随币种</label>
          </div>
          <p className={closeAll ? "warn" : ""}>{closeAll ? "将对跟随币种提交只减仓订单，可能产生手续费和已实现亏损。未完成的平仓将重试。" : "停止后保留现有仓位，需自行管理风险。"}</p>
        </>)}
        <ErrorNote error={error} />
      </div>
      <footer>
        {type !== "help" && <button type="button" className="secondary" onClick={close} disabled={busy}>取消</button>}
        <button className={type === "delete" || closeAll ? "danger" : "primary"} type="submit" disabled={busy}>
          {busy ? <><LoaderCircle className="spin" />处理中…</> : submitLabel}
        </button>
      </footer>
    </form>
  </dialog>;
}
