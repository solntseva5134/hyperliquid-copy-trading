// Offline UI checks (no exchange access). Requires Chrome or CHROME_BIN.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import type { Overview } from "../src/types.js";

const server = await createServer({ root: "web", server: { host: "127.0.0.1", port: 0 } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--disable-gpu"],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  const state: Overview = { network: "mainnet", wallets: [] };
  const account = { id: "1", name: "Wallet A", address: "0x" + "f".repeat(40), signer: "0x" + "a".repeat(40), task: null };
  const failures: string[] = [];
  const click = (name: string) => page.getByRole("button", {name, exact: true}).click();
  const fits = async () => assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Mobile: only the data table should scroll horizontally",
  );
  page.on("pageerror", e => failures.push(e.message));
  await page.route("**/api/**", route => {
    const req = route.request();
    if (req.url().includes("/logs")) return route.fulfill({json: { total: 1, items: [{
      time: Date.now(), source: "timer", result: "skipped", coin: "—", before: "—", target: "—",
      reason: "读取超时", side: null, size: "0", latency: null,
    }] }});
    if (req.url().endsWith("/dashboard")) return route.fulfill({json: {
      positions: [], orders: [{ coin: "BTC", side: "buy", price: "94000", size: "1", time: Date.now() }],
      fills: Array.from({length:16},(_,i) => ({
        coin: i === 15 ? "ETH" : "SOL", side: "sell", price: "12.3", size: "1.2",
        fee: "0.00001", pnl: "-2", time: Date.now() - i,
      })),
      value: "0", margin: "0", usdc: "0", withdrawable: "0", updatedAt: Date.now(),
    }});
    if (req.method() === "POST") state.wallets.push(account);
    if (req.method() === "PUT") account.name = req.postDataJSON().name;
    if (req.method() === "DELETE") state.wallets = [];
    return route.fulfill({ json: state });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  const add = page.getByRole("button", {name: "添加钱包", exact: true});
  await add.first().waitFor();
  assert.equal(await add.count(), 1, "F1: new user can add a follower");
  console.log("F1: add wallet visible");
  if (process.env.UI_PREVIEW) await page.screenshot({ path: process.env.UI_PREVIEW });
  await page.setViewportSize({width: 390, height: 844});
  await fits();
  if (process.env.UI_PREVIEW) await page.screenshot({ path: process.env.UI_PREVIEW + ".mobile.png" });
  await add.click();
  assert.equal(await page.locator("input[type=password]").getAttribute("name"),null);
  await page.locator("input[name=name]").fill(account.name);
  await page.locator("input[name=address]").fill(account.address);
  await page.locator("input[type=password]").fill("test-only");
  await click("保存钱包");
  await page.locator(".wallet-bar").waitFor();
  await page.getByText("暂无仓位").waitFor();
  await fits();
  await page.getByText("当前挂单", {exact:false}).first().click();
  await page.getByText("94,000").waitFor();
  await click("成交历史");
  await click("下一页");
  await page.getByText("ETH").waitFor();
  console.log("F3: mobile orders and paginated fills visible");
  await click("执行日志");
  await page.getByText("读取超时").waitFor({timeout: 3000}).catch(() => {});
  assert.deepEqual(failures, [], "F5: missing sizes should not throw");
  assert.ok(await page.getByText("读取超时").isVisible());
  console.log("F5: missing sizes render without error");
  await fits();
  await click("编辑钱包");
  assert.equal(await page.locator("input[type=password]").inputValue(), "");
  await page.locator("input[name=name]").fill("钱包 B");
  await click("保存钱包");
  await page.locator(".selector span").filter({hasText:"钱包 B"}).waitFor();
  await click("删除钱包");
  await click("确认删除钱包");
  await page.getByText("添加你的第一个跟单钱包").waitFor();
  console.log("F1: mobile edit, key non-disclosure and delete confirmed");
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server.close();
}
