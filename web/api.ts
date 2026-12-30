import { useEffect, useState } from "react";
import type { Overview } from "../src/types.js";

export type Account = Overview["wallets"][number];
export type Popup = "add" | "edit" | "delete" | "help" | "task" | "start" | "pause" | "resume" | "stop";

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch("/api" + path, { cache: "no-store", ...init });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || "请求失败，请稍后重试");
  return body;
}

// A response for a previous account or page must never replace the current one.
export function usePoll<T>(path: string, period: number, refresh: number) {
  type Snapshot = { path: string; data?: T; error?: string; time?: number };
  const [snapshot, set] = useState<Snapshot>({ path });
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let active = false;
    async function load() {
      if (active) return;
      active = true;
      const { signal } = controller;
      try {
        const data = await api<T>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(9500)]) });
        if (!signal.aborted) set({ path, data, time: Date.now() });
      } catch (e) {
        if (!signal.aborted) set(prev => ({
          ...(prev.path === path ? prev : { path }),
          error: e instanceof Error ? e.message : "读取失败",
        }));
      } finally {
        active = false;
      }
    }
    void load();
    const timer = window.setInterval(load, period);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [path, period, refresh]);
  return [snapshot.path === path ? snapshot : { path }, set] as const;
}
