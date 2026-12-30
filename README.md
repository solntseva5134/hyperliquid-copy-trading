# Mirror · 个人版 Hyperliquid 跟单网站

单用户、多个独立钱包、每个钱包一个 Leader。跟随 Hyperliquid 主永续市场的**已成交仓位**，不复制挂单。浏览器只接入同源本地服务，关闭网页不停止后台任务。

[验收核对表](docs/acceptance.md) · [双钱包演示视频（3 分 15 秒，离线模拟）](docs/Mirror-Demo.mp4)

## 1. 用 Docker 启动

克隆仓库或下载并解压源码后，进入含 `docker-compose.yml` 的目录。只需 Docker Engine 和 Compose v2，不需要宿主 Node、外部数据库或建表命令。首次运行：

```sh
cp .env.example .env && docker compose up -d --build
```

访问 **http://127.0.0.1:3000**。默认主网、新库无钱包、无任务。检测健康：`docker compose ps` 或访问 [/api/health](http://127.0.0.1:3000/api/health)。首次拉取 Node 镜像需能访问镜像仓库。若端口占用，在 `.env` 改 `WEB_PORT` 后再启动。已有环境不要覆盖 `.env`。

| 配置 | 默认值 | 作用 |
|---|---|---|
| `HL_NETWORK` | `mainnet` | 可选 `testnet`，应用后执行 `docker compose up -d --force-recreate`。不同网络分库；切回时原先运行中的任务会恢复。切换前先核实持仓并停止旧任务。 |
| `WEB_PORT` | `3000` | 仅映射到 127.0.0.1。只接受 localhost / 回环 Host 与同源浏览器请求。 |
| `APP_MASTER_KEY` | 空 | 可显式填写随机 32 字节的 64 位十六进制密钥，无 0x。空时首次生成随机密钥，单独存放在密钥卷。这里**不是**钱包私钥。已有库不接受换钥直启。 |

```sh
docker compose logs -f --tail=80 mirror   # JSON 事件、成交结果、拒单理由
docker compose stop                      # 暂停进程，不平仓
docker compose start                     # 同网络自动恢复运行中/平仓中的任务
docker compose down                      # 删除容器，保留命名卷
docker compose up -d                     # 重新挂载并恢复
```

数据库卷 `mirror_data` 与密钥卷 `mirror_keys` 必须分别备份；用了环境密钥则还须离线保管原密钥。备份前先停止服务，恢复时保证只有一个实例使用该账户。**不要执行 `down -v`**，会删除持久化数据和自动密钥。不提供公网多用户认证；不要开放端口、配置公网转发或共用不可信主机。

## 2. 主网验收操作

**主网会真实交易。** 全新安装不含账户、任务或签名私钥。请在验收方本机配置授权，核对网络和参数后再手动启动任务。已有数据卷中处于运行中或平仓中的任务可能在服务重启时继续执行。离线回归入口见第 5 节。

1. 在 [HL 主网 API 页面](https://app.hyperliquid.xyz/API) 或 [测试网 API 页面](https://app.hyperliquid-testnet.xyz/API) 分别给 A、B 授权专用 API 钱包。保持主机时间同步。不要将密钥发给他人、写进题面、截图或提交到仓库。
2. 添加钱包：名称、**主账户**地址、签名私钥。建议独立 API 钱包；也支持地址相符的主账户签名。页面不回显私钥。核对永久合约账户价值、可提现、已用保证金和现货 USDC；对照持仓、委托和成交记录。切换钱包使用左上选择器。
3. 让 L1 在官方界面先持有 BTC 多、ETH 空。在「跟单任务」里设置 A：仓位同步、比例 `0.1`；B：只跟新单、比例 `0.2`。**验收普通场景先把单币上限调高至高于预期目标**，否则会触发截断；滑点输入 `1` 代表 1%。保存后分别点击「启动跟单」并核对二次确认。启动和恢复会校验签名授权。主网确认后会自动发出实际交易。
4. 在 L1 开 SOL、加仓、减半、反手、清仓；再试挂单不成交与改价成交。查看任务对比、已锁币种与「执行日志」。分场景步骤和待记录字段见 [验收表](docs/acceptance.md)。
5. 「暂停」不平仓，恢复按最新快照补齐。「停止」可保留仓位，也可平掉本次任务纳入管理的币种；有余量时维持“平仓中”并重试。取消平仓会停止重试，剩余仓位需手动处理。停止后再启动是全新一轮，不继承旧跟随范围。先停止再换 Leader、模式、签名钱包或删除。
6. 修改名称时可留空私钥；更换主账户需新私钥并会清空旧任务和执行记录。删除钱包不撤销 HL 授权，也不平仓。需要时在官方界面另行撤销。

**仓位归属**：以币种而不是订单来源管理。在跟随币种上，手工开平、部分 IOC、漏事件造成的偏差会在对账时纠正；原有同币种仓位也可能被调整。未纳入、仍锁定及只解锁尚未重新开仓的币种不动。建议用独立跟单账户。

## 3. 架构与代码导览

```text
React 看板 / 参数 / 对比 / 日志
          │ 同源 JSON，金额与数量为十进制字符串，时间为毫秒
          ▼
Node HTTP + Zod ──────── Ledger / SQLite（钱包密文、任务、执行记录、nonce）
          │                         ▲
          └── Engine ────────────────┘
                │ 纯函数 rules：目标、取整、拆单、锁定
                ▼
          Hyperliquid adapter ── /info、userFills WS、签名 /exchange
```

- [前端](web/main.tsx) / [面板](web/panels.tsx)：当前钱包看板每 6 秒读取；概览、对比和日志每 4 秒轮询本地服务。切换账户丢弃旧请求，出错保留旧值并标识。历史每页 15 条；日志每页 30 条。时间为浏览器本地时区。
- [API](src/http.ts) / [共享类型](src/types.ts)：`GET /api/overview`，`POST /api/wallets`，`PUT|DELETE /api/wallets/:id`，以及该路径下 `GET dashboard`、`GET logs?page=1&limit=30`、`PUT task`、`POST command`。写操作必须使用 JSON。禁止自跟、启动循环跟随和并发修改同一钱包。
- [存储](src/store.ts) / [配置](src/config.ts)：Node 22 内置 SQLite，建表、外键、WAL、FULL 同步与排他锁。AES-256-GCM 每次随机 96 位 IV，绑定网络、钱包 ID、主账户与签名地址；启动核验密钥，密钥卷文件权限 0600。服务只返回白名单字段，不记录请求体或完整异常对象。数据库泄露和数据库连同密钥同时泄露是不同威胁；能控制本机进程者仍有交易能力。
- [适配器](src/exchange.ts) / [字段校验](src/hlData.ts) / [限流](src/hlTransport.ts)：查询主账户，按主市场元数据原索引映射 asset，过滤现货和 HIP-3。看板账户价值、保证金来自 `marginSummary`，标记价使用同一快照的仓位价值除以绝对数量；现货 USDC 单列，不重复累加。读取最近成交后按时间增量补齐，重叠 15 秒并去重；上限 2,000 条。
- [引擎](src/engine.ts) 与 [规则](src/rules.ts) 只依赖 Store/Exchange 契约；测试可替换撮合端。一个 Node 进程，一个跟随钱包一条串行队列，不同钱包并行，SQLite 排他锁阻止同卷第二实例抢单。

## 4. 对账与风控逐项说明

| 规则 | 实现与取舍 |
|---|---|
| 触发 | 按 Leader 共用一个 `userFills` 订阅，忽略历史快照，SDK 断线重连重订阅。短时间事件合并，不按成交数量累加。每 4 秒轮询 Leader 持仓变化补漏，约每 30–32 秒全量对账。启动、恢复、运行中改参即对账。只挂单不成交不改变目标。 |
| 只跟新单 | 首次成功读取后立即持久化非零币种锁，再读取 follower。首读失败时等待基线而非把失败当空仓；以首个有效快照为准。每次按**当前**仓位移除归零锁，重启同样处理。错过整个归零再开仓过程、恢复时已经非零，无法仅凭当前状态识别这次归零。 |
| 目标 | Decimal 64 位精度，先将带符号的 `L × r` 按 szDecimals 向零截断；若超限，以原符号乘 `trunc(上限 / mark)`，日志标识截断。偏差为目标减实际。强平与主动平仓一样按归零处理。 |
| 限价与数量 | 买入 `mid × (1 + 滑点)` 向下、卖出 `mid × (1 − 滑点)` 向上，避免越过最大滑点。最多 5 位有效数字、小数不超过 `6 − szDecimals`，整数合法。IOC 不留下剩余委托；数量来自已截断目标与交易所合法实际仓位之差。 |
| 最小额、反手 | 绝对偏差 × 标记价低于 10 美元则跳过，目标为零除外，按实际数量 reduceOnly 全平。所有减仓都只减仓。反手先 reduceOnly 平，再按全成回报开新方向；只部分成交时不穿零，后续对账补齐。第二腿不足 10 美元则保持平仓并记原因。 |
| 杠杆 | 新开仓前设为 Leader、任务上限及市场上限的最小值，跟随全仓/逐仓。收紧上限时即使无需改数量也检查已有杠杆。可用保证金不足、市场禁止切换时以 HL 拒单为准。 |
| 互斥与恢复 | 任务变更、事件、定时器共用钱包队列。每笔 IOC 生成 128 位 cloid，发出前持久化预期仓位，收到回报后按实际成交量更新。读到预期值立即解除保护，否则等待 12 秒再按新快照计算；拒绝超过 5 秒或时间倒退的账户数据。超时不盲重发，重启不重播历史订单。 |
| 异常 | 读超时、缺字段、重复币种或过旧数据均跳过并记错，绝不推断空仓。仅用户主动停止并平仓不依赖 Leader。拒单按钱包和币种退避 15/30/60/120/240/300 秒；加仓拒单不阻止新的减仓。日志保留经敏感串过滤的原始理由。 |
| 指标 | 只有收到成交时间才记录从 Leader 成交到本地提交订单调用的毫秒差，轮询补偿等未知时间显示“—”。对比为最近对账快照，IOC 后先按回报更新，下一轮核实。暂停期间不跟单，快照不代表实时时价。 |
| 共享与限频 | 并发同账户请求合并，状态短缓存 200ms，下单和成交后失效。市场/看板 4.5 秒缓存。滚动 60 秒计权，本地总预算 1,180；看板到 1,040 就降载，历史查询预留最高页权重，给交易留空间。多个应用共用出口、频繁切换大量账户时仍可能触及官方限流。 |

**签名**：使用固定版本的 [TypeScript SDK](https://github.com/nktkas/hyperliquid) + viem。只把签名账户交给 SDK 做 L1 action 序列化、哈希和 EIP-712 签名，密钥不发送给 HL。按真实签名人（不一定是查询主地址）在 SQLite 原子分配 `max(当前毫秒, 上次 + 1)`，重启不重置，指令有效期 10 秒。通过 `userRole` 核对代理关系，成功结果短时缓存。不要在独立进程间复用签名人。见官方 [签名](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/signing)、[nonce 与代理](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets)、[精度](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size)、[IOC](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint)、[限频](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)。

## 5. 测试、重建与答辩

仅有 Docker 时，一条命令执行离线回归，测试容器无外网，不挂真实卷：

```sh
docker build --target test -t mirror-hl-test . && docker run --rm --network none mirror-hl-test
```

本机开发用 Node 22.13+、npm、Chrome（仅浏览器检查需要）：

```sh
npm ci
npm test
npm run check
npm run release
npm run test:ui
node --import tsx tests/browser.ts
```

`tests/system.test.ts` 走 HTTP、加密数据库、真实 SDK 签名和内存模拟成交，覆盖恢复及反手；`tests/browser.ts` 在随机回环端口用真实页面操作双钱包和调仓引擎，撮合为隔离替身。普通构建为 `npm run build`，本机启动 `npm start`（显式设置环境变量；本机卷路径与 Docker 不同，勿同时运行同一账户）。

为满足三分钟启动，仓库包含 JS 预构建和第三方许可。Docker 用 `scripts/fingerprint.mjs` 对照源文件、锁文件和构建物哈希；变动则从锁文件重新编译，未修改的交付包不需要下载 npm 依赖。校验只用于检测陈旧构建，不是发行人签名。强制源码重建：`docker compose build --build-arg REBUILD=1`，然后 `docker compose up -d`。重新打包前先跑 `npm run release`。只改规则示例：在 `tests/rules.test.ts` 添加边界断言，再改 `src/rules.ts`，跑回归。

## 6. 边界与实测范围

- 单机单用户、单钱包一个 Leader；不支持子账户、Vault 代签、挂单镜像、跟随现货、HIP-3、跨钱包净额清算或资金划转。不附真实凭证。
- 题设时间窗是验收目标，不是对交易所网络的保证。限频、断线、极端行情、拒单和部分成交会影响时延；截断是以当轮标记价计算的目标，不是价格持续波动下的硬性敞口保证。目标非零且差额不足 10 美元时按题设不交易。cloid 用于追踪，持久化保护并不等价于交易所端严格 exactly-once。
- `node:sqlite` 在 Node 22 可能打印实验性提示。SQLite 日志尚无自动归档；长时间运行需监测磁盘。账户价值按主永续口径，统一保证金等其他产品口径未独立核验。
- 验证证据见 [验收记录](docs/acceptance.md)。主网有资金的 A/B/C 与可操作的 L1/L2 同场验收尚待执行；公开读取和模拟成交不等于官方前端逐项核对或真实成交证明。

### 实际投入时间

本次 AI 辅助开发与验证从 2026-12-24 23:25（纽约）开始，到 23:42 完成应用、离线模拟、Docker 验证和演示制作，约 17 分钟墙钟时间（任务并行，非人工工时；不含提交方主网验收及答辩准备）。仓库附有 3 分 15 秒带字幕的离线模拟演示，画面来自双钱包浏览器测试，不是实盘录像。
