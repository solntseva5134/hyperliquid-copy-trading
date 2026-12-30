import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { z } from "zod";
import { Decimal } from "decimal.js";
import type { Ledger } from "./store.js";
import type { Config, Command, Dashboard, Network, Overview, PublicTask, Signer, Task } from "./types.js";
import { ClientError, event } from "./errors.js";

interface Controls {
  configure(id: string, config: Config): Promise<void>;
  command(id: string, command: Command): Promise<void>;
}
interface ReadApi {
  verify(signer: Signer): Promise<void>;
  dashboard(address: string): Promise<Dashboard>;
}

const address = z.string().trim().regex(/^0x[\da-f]{40}$/i).toLowerCase()
  .refine(a => !/^0x0+$/.test(a));
const wallet = z.strictObject({
  address, name: z.string().trim().min(1).max(40).regex(/^[^\x00-\x1f\x7f]+$/),
  privateKey: z.string().trim().regex(/^(?:0x)?[a-f0-9]{64}$/i).optional()
});
const positive = (max: number) => z.string().trim().regex(/^\d{1,13}(?:\.\d{1,16})?$/)
  .transform(s => new Decimal(s).toFixed()).refine(s => new Decimal(s).gt(0) && new Decimal(s).lte(max));
const config = z.strictObject({
  leader: address, mode: z.enum(["sync","new"]),
  ratio: positive(100), maxNotional: positive(1e12),
  maxLeverage: z.number().int().min(1).max(100), slippage: positive(0.2).default("0.01")
});
const action = z.strictObject({ command: z.enum(["start","pause","resume","stop","close"]) });
const paging = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(30)
});

// Explicit projections, not object rest: newly added internal fields stay private.
function taskView(t: Task | null): PublicTask | null {
  if (!t) return null;
  const { walletId, leader, mode, ratio, maxNotional, maxLeverage, slippage, status, comparison, updatedAt } = t;
  return { walletId, leader, mode, ratio, maxNotional, maxLeverage, slippage, status, comparison, updatedAt,
    pendingBaseline: status === "running" && !t.initialized };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new ClientError("请使用 JSON 请求", 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new ClientError("输入过长",413);
    chunks.push(chunk);
  }
  if (req.method === "DELETE" && !size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ClientError("请求格式错误"); }
}

function access(req: IncomingMessage) {
  const {host, origin} = req.headers;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(host)
      || (origin !== undefined && origin !== "http://" + host)
      || req.headers["sec-fetch-site"] === "cross-site") {
    throw new ClientError("只允许本机同源访问", 403);
  }
}

const notFound = () => new ClientError("未找到资源", 404);
const mime: Record<string,string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2":"font/woff2"
};
async function staticFile(path: string, res: ServerResponse) {
  const file = path === "/" ? "/index.html" : path;
  const type = mime[extname(file)];
  if (!type || !/^\/(?:assets\/)?[a-zA-Z0-9_.-]+$/.test(file)) throw notFound();
  const data = await readFile(join("dist/web",file)).catch(() => { throw notFound(); });
  res.setHeader("Content-Type",type);
  res.end(data);
}

function rejectCycle(db: Ledger, id: string) {
  const edges = new Map<string,string>();
  for (const w of db.wallets()) {
    const t = db.task(w.id);
    if (t && (t.status === "running" || t.status === "paused" || w.id === id)) edges.set(w.address,t.leader);
  }
  const seen = new Set<string>();
  let addr: string | undefined = db.wallet(id).address;
  while (addr) {
    if (seen.has(addr)) throw new ClientError("钱包之间存在循环跟单，请更换 Leader",409);
    seen.add(addr);
    addr = edges.get(addr);
  }
}

export function makeServer(network: Network, db: Ledger, engine: Controls, api: ReadApi) {
  const busy = new Set<string>();
  const overview = (): Overview => ({
    network,
    wallets: db.wallets().map(w => ({ ...w, task: taskView(db.task(w.id)) }))
  });
  async function route(req: IncomingMessage, url: URL) {
    const {pathname} = url;
    const method = req.method;
    if (method === "GET") {
      if (pathname === "/api/health") return {ok:true, network};
      if (pathname === "/api/overview") return overview();
    }
    const body = method === "GET" ? undefined : await readBody(req);
    if (pathname === "/api/wallets" && method === "POST") {
      db.put(wallet.parse(body));
      return overview();
    }
    const match = /^\/api\/wallets\/([0-9a-f-]{36})(?:\/(dashboard|logs|task|command))?$/.exec(pathname);
    if (!match) throw notFound();
    const [,id,part] = match;
    const w = db.wallet(id);
    if (method === "GET" && part === "logs") {
      const {page, limit} = paging.parse(Object.fromEntries(url.searchParams));
      return db.logs(id,page,limit);
    }
    if (method === "GET" && part === "dashboard") {
      try { return await api.dashboard(w.address); }
      catch { throw new ClientError("Hyperliquid 钱包数据暂不可用，请稍后刷新",502); }
    }
    // Control operations, key rotations and deletion share one mutation fence.
    if (busy.has(id)) throw new ClientError("钱包操作正在进行，请稍后再试",409);
    busy.add(id);
    try {
      if (!part && method === "PUT") db.put(wallet.parse(body),id);
      else if (!part && method === "DELETE") db.delete(id);
      else if (part === "task" && method === "PUT") {
        await engine.configure(id,config.parse(body));
      } else if (part === "command" && method === "POST") {
        const {command} = action.parse(body);
        if (command === "start" || command === "resume") {
          if (!db.task(id)) throw new ClientError("请先保存跟单配置");
          try { await api.verify(db.signer(id)); }
          catch { throw new ClientError("签名授权校验失败，请核对网络、主账户地址与 API 钱包授权，或稍后重试",422); }
          rejectCycle(db,id);
        }
        await engine.command(id,command);
      } else throw notFound();
      return overview();
    } finally { busy.delete(id); }
  }
  return createServer({requestTimeout:15000,headersTimeout:10000},async (req,res) => {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type","application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      access(req);
      const url = new URL(req.url ?? "/","http://localhost");
      if (req.method === "GET" && !url.pathname.startsWith("/api/")) return await staticFile(url.pathname,res);
      const data = await route(req,url);
      res.end(JSON.stringify(data));
    } catch (err) {
      const error = err instanceof ClientError ? err :
        err instanceof z.ZodError ? new ClientError("请检查地址、私钥、数字范围及必填项") :
        new ClientError("服务暂时不可用",500);
      if (error.status >= 500) event("http_error", {status:error.status});
      res.statusCode = error.status;
      res.end(JSON.stringify({error:error.message}));
    }
  });
}
