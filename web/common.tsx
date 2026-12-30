import React, { useState } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, Inbox, LoaderCircle, TriangleAlert } from "lucide-react";
import { Decimal } from "decimal.js";
import type { Status } from "../src/types.js";

export const shorten = (s: string) => s.slice(0, 6) + "…" + s.slice(-4);
export const percent = (s: string) => new Decimal(s).times(100).toFixed();
export const time = (n: number) => new Date(n).toTimeString().slice(0, 8);

export function DateCell({ value }: { value: number }) {
  const date = new Date(value);
  return <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>
    {date.getFullYear()}-{String(date.getMonth() + 1).padStart(2, "0")}-{String(date.getDate()).padStart(2, "0")} {time(value)}
  </time>;
}

export const statusText = {
  running: "运行中", paused: "已暂停", stopped: "已停止", closing: "平仓中",
};

export function Badge({ status }: { status?: Status }) {
  return <span className={"tag " + (status || "")}><i className="dot" />{status ? statusText[status] : "未配置"}</span>;
}

export function Address({ value, full }: { value: string; full?: boolean }) {
  const [copy, setCopy] = useState("");
  async function onCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopy("已复制");
    } catch {
      setCopy("请手动复制");
    }
    setTimeout(() => setCopy(""), 2400);
  }
  return <span className="address mono" title={value}>
    <span>{full ? value : shorten(value)}</span>
    <button type="button" aria-label="复制地址" className="copy" onClick={onCopy}>
      {copy === "已复制" ? <Check /> : <Copy />}{copy && <span>{copy}</span>}
    </button>
  </span>;
}

export function fmt(s: string, decimals?: number) {
  if (s === "—") return s;
  const parts = new Decimal(s).toFixed(decimals).split(".");
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return parts.join(".");
}

export function Signed({ value }: { value: string }) {
  const sign = new Decimal(value).cmp(0);
  return <span className={sign > 0 ? "positive" : sign < 0 ? "negative" : ""}>
    {sign > 0 && "+"}{fmt(value)}
  </span>;
}

export function ErrorNote({ error, stale }: { error?: string; stale?: boolean }) {
  return error ? <div role="alert" className="error-note">
    <TriangleAlert /><span>{error}{stale && " · 仅显示上次成功读取的数据"}</span>
  </div> : null;
}

type TableProps = {
  columns: string[];
  empty: string;
  loading?: boolean;
  rows?: React.ReactNode[][];
};

export function Table({ columns, empty, loading, rows }: TableProps) {
  return <>
    <div className="table-scroll">
      <table>
        <thead><tr>{columns.map(c => <th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>{rows?.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
      </table>
    </div>
    {!rows?.length && <div className="empty" role="status">
      {loading ? <LoaderCircle className="spin" /> : <Inbox />}
      <span>{loading ? "正在读取…" : empty}</span>
    </div>}
  </>;
}

export function Pagination({ page, limit, total, set }: {
  page: number; limit: number; total: number; set: (n: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / limit));
  if (pages <= 1 && page <= 1) return null;
  return <div className="pagination">
    <span>共 {total} 条</span>
    <button className="icon-btn" aria-label="上一页" disabled={page <= 1} onClick={() => set(page - 1)}><ChevronLeft /></button>
    <span>{page} / {pages}</span>
    <button className="icon-btn" aria-label="下一页" disabled={page >= pages} onClick={() => set(page + 1)}><ChevronRight /></button>
  </div>;
}
