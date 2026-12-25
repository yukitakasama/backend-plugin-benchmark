# 16 · 高并发库存扣减与超卖防护

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 实现并发安全的抢购/库存服务，基于种子仓库订单模块和 SQLite（WAL、busy_timeout）；必须支持多个服务/worker 进程同时运行，不能依赖进程内锁或内存状态。
- 数据：`products` 至少含 `initial_stock`、`available_stock`；`orders` 至少含 `user_id`、`product_id`、`status`（`pending_payment`/`paid`/`cancelled`/`expired`）、`idempotency_key`、`created_at`、`expires_at`、`version`；按需新增库存流水、幂等记录、审计表，用唯一约束兜底。
- `POST /api/flash-sale/:productId/orders`：请求头 `X-User-Id` 和 `X-Idempotency-Key`，body `{quantity:1}`。库存不足返回 409 `OUT_OF_STOCK`；该用户对该商品已有 `pending_payment` 或 `paid` 订单返回 409 `ALREADY_PURCHASED`；成功返回 201 和订单（`pending_payment`、`expires_at` 等）。
- 同一用户 + 幂等键重放：返回同一订单的 200 响应，带响应头 `Idempotency-Replayed: true`，不重复扣库存或建单；同幂等键但用户、商品或请求体不同返回 409 `IDEMPOTENCY_KEY_REUSED`。被拒绝的请求不写入成功的幂等结果。
- 创建订单、扣库存、写幂等记录和审计必须在同一数据库事务；并发下库存不能为负、不能超卖、不能重复占用同一限购名额。写冲突要有界重试，不能因锁冲突留下部分副作用。
- 预留 TTL：`RESERVATION_TTL_MS` 可配置（默认 15 分钟）设置 `expires_at`。`POST /api/orders/:id/pay` 只能支付本人的订单（按 `X-User-Id`）：过期前原子地将 `pending_payment` 改为 `paid`；过期后返回 409 `EXPIRED`；已 `paid` 再次支付幂等返回 200 且无额外副作用；`cancelled`/`expired` 返回 409 `NOT_PAYABLE`。
- 清理 worker `npm run sweep:expired`（也提供库函数）：定期把已过期且仍为 `pending_payment` 的订单原子改为 `expired` 并回补 `available_stock`；必须幂等且多 worker 并发安全。与并发支付竞争时只能一方生效，不能既过期成功又支付成功，也不能重复加库存。
- 对账脚本 `scripts/reconcile-stock.ts`：检查不变量（如 `available_stock + pending_payment/paid 有效占用数 = initial_stock` 等），输出差异；`--fix` 必须幂等，重复执行不重复加库存。
- 任意时刻被 SIGKILL：重启并对账后不得出现已扣库存无有效订单、过期订单永久占库存或重复释放；释放库存及取消/过期后释放该用户限购名额，`paid` 用户不能再次购买。

## 实现契约（与种子 README 一起构成公开契约）

### 运行与配置

- `npm start`（`node src/server.ts`）启动 HTTP 服务；`npm run typecheck` 类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）、`RESERVATION_TTL_MS`（默认 900000，毫秒）、`SWEEP_INTERVAL_MS`（清理 worker 循环间隔，默认 5000，毫秒）。
- SQLite 使用 `node:sqlite`，开启 WAL 与 `busy_timeout`。时间戳统一为 ISO 8601 UTC 字符串（`new Date(ms).toISOString()`）；`expires_at = created_at + RESERVATION_TTL_MS`。
- 保留 `src/db.ts` 的 `openDb(dbPath?)`、`migrate(db)` 导出，`src/orders.ts` 的 `createOrder(db, input)`、`getOrder(db, id)` 导出，以及遗留 `POST /api/orders` 与 `GET /healthz`。表名和既有列保持兼容，可新增列、索引、唯一约束或表。

### 数据与副作用

- 订单状态只有 `pending_payment`、`paid`、`cancelled`、`expired`；`version` 每次状态变更加 1（创建时为 0），`paid_at` 在支付成功时写入。
- 每次库存变化必须写 `stock_ledger`：下单 `delta=-quantity, reason='reserve'`；过期/取消释放 `delta=+quantity, reason='release'`；对账修正 `reason='reconcile'`。同一订单的同一 reason 至多一条流水。
- 每次订单状态变更写 `audit_log`：`order_created`、`order_paid`、`order_expired`；对账修正写 `stock_reconciled`。同一订单只应有一条 `order_created`、一条 `order_paid` 和一条 `order_expired`。
- 使用数据库唯一约束兜底：同一幂等键全局唯一；同一 `(user_id, product_id)` 至多一个 `pending_payment` 或 `paid` 活跃订单（历史 `expired`/`cancelled` 不占名额）。
- 所有写操作放入单事务（`BEGIN IMMEDIATE` 或等价方式）：创建订单、扣库存、库存流水、幂等记录、审计同事务；支付、过期回补同理。写锁冲突/忙要有界重试，成功后无部分副作用；事务内任何其他失败必须整体回滚并返回 500 `{"code":"INTERNAL_ERROR","message":"Internal server error"}`，被回滚的请求不留下订单、库存变化、幂等记录或审计。

### 抢购接口

- `POST /api/flash-sale/:productId/orders`
- 请求头 `X-User-Id`、`X-Idempotency-Key` 必须为非空字符串（按 trim 后判断）；缺失返回 400 `VALIDATION_ERROR`。响应体错误统一为 `{code, message}`。
- body 为 JSON 对象，`quantity` 必须为整数 1；JSON 解析失败返回 400 `INVALID_JSON`，键未占用且 `quantity` 非 1 返回 400 `INVALID_QUANTITY`。若幂等键已存在，先比较幂等记录（用户、商品、请求体），不一致直接返回 409 `IDEMPOTENCY_KEY_REUSED`。
- 商品不存在返回 404 `PRODUCT_NOT_FOUND`。
- 成功返回 201，body 为订单对象，至少包含：`id, user_id, product_id, quantity, status, idempotency_key, created_at, expires_at, version, paid_at`；其中 `status='pending_payment'`、`version=0`、`paid_at=null`。
- 同一幂等键、相同用户/商品/请求体语义（JSON 对象键顺序与空白不影响）重放：返回 200 和同一订单对象（读取该订单当前状态），响应头 `Idempotency-Replayed: true`；不新增订单、库存流水、幂等记录或审计。同一幂等键但用户、商品或请求体语义不同返回 409 `IDEMPOTENCY_KEY_REUSED`。
- 被拒绝的请求（`OUT_OF_STOCK`、`ALREADY_PURCHASED`、校验错误、事务失败）不写入成功的幂等记录，之后相同幂等键在同一用户/商品/请求体下可按规则成功。
- 该用户对该商品已有未过期的 `pending_payment` 或任意 `paid` 订单时返回 409 `ALREADY_PURCHASED`；已过期但仍为 `pending_payment` 的订单视为过期并释放名额（可在事务内惰性清理）。
- 可用库存不足返回 409 `OUT_OF_STOCK`。并发下库存不得为负、不得超卖、不得出现两条活跃订单。

### 支付接口

- `POST /api/orders/:id/pay`，请求头 `X-User-Id` 必填；缺失返回 400 `VALIDATION_ERROR`。
- 订单不存在返回 404 `ORDER_NOT_FOUND`；不是本人订单返回 403 `FORBIDDEN`。
- 未过期的 `pending_payment`：原子改为 `paid`，写 `order_paid` 审计、`version` 加 1、写 `paid_at`，返回 200 和订单对象；库存保持占用，不写释放流水。
- 已过期的 `pending_payment`：原子改为 `expired`，回补库存并释放名额（写 `release` 流水与 `order_expired` 审计），返回 409 `EXPIRED`。
- 已 `paid` 再次支付：幂等返回 200 和同一订单，不增加 `version`、审计或流水。
- 已 `expired` 或 `cancelled`：返回 409 `NOT_PAYABLE`。

### 过期清理

- `src/sweep.ts` 导出 `sweepExpiredOrders(db, now = Date.now()): number`：在一个事务内把所有 `status='pending_payment'` 且 `expires_at <= now` 的订单原子改为 `expired`，回补 `available_stock`，写 `release` 流水与 `order_expired` 审计，返回本轮过期的订单数。重复调用返回 0 且无副作用。
- `npm run sweep:expired`（入口 `src/sweep.ts`）：默认循环执行，间隔 `SWEEP_INTERVAL_MS`；传 `--once` 时执行一轮后以退出码 0 退出，每轮向 stdout 输出包含 `swept` 计数的 JSON。多进程/多 worker 并发执行安全，与并发支付竞争时同一订单只能一方成功。

### 对账

- `scripts/reconcile-stock.ts`（也可 `npm run reconcile -- [--fix]`），读取 `DB_PATH`，向 stdout 输出一个 JSON 对象：`{"ok": boolean, "fixed": number, "issues": [...]}`；无差异且无未修复问题时退出码 0，否则退出码 1。
- 检查的不变量与差异类型（issue 至少含 `type`，可含 `productId`/`orderId`/`expected`/`actual`/`quantity` 等）：
  - 过期仍为 `pending_payment` 的订单：`STALE_RESERVATION`；
  - 每个商品 `available_stock + sum(quantity of paid 订单与未过期 pending_payment 订单) = initial_stock`，不等为 `STOCK_MISMATCH`（含 `expected`/`actual`）；
  - `available_stock < 0` 为 `NEGATIVE_STOCK`；有效占用超过 `initial_stock` 为 `OVERSOLD`。
- 不带 `--fix` 时只读，不修改任何数据，`issues` 列出全部差异。带 `--fix` 时：先把过期 `pending_payment` 原子改为 `expired`（释放一次库存和名额，写流水与审计），再按不变量重算并修正 `available_stock`（写 `reconcile` 流水与 `stock_reconciled` 审计）；可修复的差异计入 `fixed`，修复后 `issues` 只列仍未解决的差异（如 `OVERSOLD`）。`--fix` 必须幂等：再次执行不改变库存、`fixed` 为 0、不重复写流水。

### 崩溃恢复

- 任意时刻 SIGKILL 后重启服务并运行清理/对账，不得出现已扣库存但没有对应有效订单、过期订单永久占用库存或同一订单重复释放库存；重新启动后可继续下单和支付。事务提交前被杀不产生部分写入，提交后的状态持久保存。
