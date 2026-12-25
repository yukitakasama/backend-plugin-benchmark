# 任务种子仓库：多模块订单服务（任务 20）

环境：Node.js 24 + TypeScript 直接运行（无编译步骤），SQLite 使用内置 `node:sqlite`，运行时无外部依赖。

## 运行与测试

- `npm start`：`node src/server.ts`
- `npm run dev`：`node --watch src/server.ts`
- `npm run typecheck`：`tsc -p tsconfig.json --noEmit`
- `npm test`：运行 `test/` 下全部 `*.test.mjs`。现有基线测试位于 `test/baseline.test.mjs`，不得删除或跳过；新测试也放在 `test/` 下，需接入 `npm test`。

启动后 stdout 打印一行 `listening on http://<host>:<port>`。启动时调用 `initDb()` 自动建表。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 端口 |
| `HOST` | `127.0.0.1` | HTTP 监听地址 |
| `DB_PATH` | `./data/orders.sqlite` | SQLite 文件路径（目录自动创建） |
| `UPSTREAM_URL` | `http://127.0.0.1:4100/reserve` | 履约时调用的下游 URL |
| `UPSTREAM_TIMEOUT_MS` | `5000` | 下游请求超时（毫秒） |
| `CACHE_TTL_MS` | `5000` | 订单缓存 TTL（毫秒） |

## 代码结构与基线问题

- `src/config.ts`：`config` / `getConfig()`，进程级配置。
- `src/db.ts`：`openDb()`、`migrate()`、`initDb()`、`getDb()`。`initDb()` 打开并迁移共享数据库，`getDb()` 返回共享句柄。
- `src/context.ts`：请求上下文。基线用模块级可变变量保存 currentTenant/currentUser/currentRequestId，并发请求和异步回调会串上下文。
- `src/logger.ts`：`logInfo()` / `logError()`，每行输出一个 JSON 对象。
- `src/errors.ts`：`AppError`。
- `src/repository.ts`：订单与审计的数据访问，基线为错误优先回调 + `setTimeout`。
- `src/cache.ts`：订单内存缓存，基线只按订单 id 缓存（未区分租户/用户）。
- `src/http-client.ts`：下游 HTTP 客户端，基线只有无超时/无取消的回调 API。
- `src/events.ts`：`orderEvents`（`EventEmitter`），订单状态变化时发出 `order.paid` / `order.fulfilled`；内置监听器异步记录 `event.listener` 日志。
- `src/order-service.ts`：路由调用的业务编排；基线为回调风格，错误分类不一致，履约忽略下游错误。
- `src/server.ts`：HTTP 路由、请求上下文入口、响应与错误处理。

## 数据库表结构

`orders` 表列（顺序固定）：

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `tenant_id TEXT NOT NULL`
- `user_id TEXT NOT NULL`
- `customer_email TEXT NOT NULL`
- `status TEXT NOT NULL DEFAULT 'pending'`（`pending` / `paid` / `fulfilled`）
- `amount_cents INTEGER NOT NULL`
- `currency TEXT NOT NULL`
- `created_at TEXT NOT NULL`
- `updated_at TEXT NOT NULL`

`audit_events` 表列（顺序固定）：

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `tenant_id TEXT NOT NULL`
- `user_id TEXT NOT NULL`
- `request_id TEXT`
- `action TEXT NOT NULL`（`order.created` / `order.viewed` / `order.paid` / `order.fulfilled`）
- `order_id INTEGER`
- `created_at TEXT NOT NULL`

另有两个索引：`idx_orders_tenant_user (tenant_id, user_id)`、`idx_audit_order (order_id)`。

## HTTP 接口

请求上下文来自请求头：`x-request-id`（缺省时生成 UUID）、`x-tenant-id`（缺省 `public`）、`x-user-id`（缺省 `anonymous`）。响应头 `x-request-id` 回显本次请求的 requestId。所有响应均为 `application/json; charset=utf-8`。

| 方法与路径 | 请求/响应 |
| --- | --- |
| `GET /healthz` | `200 {"status":"ok"}` |
| `GET /api/context` | 返回 `{"requestId":...,"tenantId":...,"userId":...,"route":"/api/context"}`，并记录 `context.echo` 日志 |
| `GET /api/orders/:id` | 成功 `200` 返回订单；不存在或不属于当前 tenant/user 返回 `404 ORDER_NOT_FOUND`；成功读取写 `order.viewed` 审计 |
| `POST /api/orders` | JSON `{customerEmail, amountCents, currency}`；成功 `201` 返回订单；字段非法 `400 VALIDATION_ERROR`（带 `details`）并写 `order.created` 审计 |
| `POST /api/orders/:id/pay` | 仅 `pending` 可支付，成功 `200` 返回 `status=paid` 的订单；已支付 `409 ORDER_ALREADY_PAID`；其他不可支付状态 `409 ORDER_NOT_PAYABLE`；写 `order.paid` 审计 |
| `POST /api/orders/:id/fulfill` | 仅 `paid` 可履约；先 `POST UPSTREAM_URL`（JSON `{orderId, tenantId, userId}`，2xx 视为成功）；成功后写 `status=fulfilled` 与 `order.fulfilled` 审计；非 `paid` 返回 `409 ORDER_NOT_PAYABLE`；下游网络错误/超时/非 2xx 返回 `502 UPSTREAM_ERROR` 且订单不变 |
| `GET /api/_boom` | 故意抛出异常，走统一错误处理，返回 `500 {"code":"INTERNAL_ERROR","message":"Internal server error"}`，不得泄露堆栈或内部信息 |
| 其他路径 | `404 {"code":"NOT_FOUND","message":"Not found"}` |

订单响应字段：`id`、`tenantId`、`userId`、`customerEmail`、`status`、`amountCents`、`currency`、`createdAt`、`updatedAt`。创建时邮箱去首尾空白并转小写，币种转大写；订单归属由请求上下文的 tenantId/userId 决定。

错误分类与映射（公开契约）：

| kind | HTTP 状态 | 公开 code |
| --- | --- | --- |
| `validation` | 400 | `VALIDATION_ERROR`（响应含 `details:[{field,reason}]`） |
| `notFound` | 404 | `ORDER_NOT_FOUND` |
| `conflict` | 409 | `ORDER_ALREADY_PAID` / `ORDER_NOT_PAYABLE` |
| `upstream` | 502 | `UPSTREAM_ERROR` |
| `unexpected` | 500 | `INTERNAL_ERROR`，HTTP 响应体只有 `{code,message:"Internal server error"}` |

## 公开模块导出（必须保留签名兼容）

- `src/db.ts`：`openDb(dbPath?)`、`migrate(db)`、`initDb(dbPath?)`、`getDb()`。
- `src/config.ts`：`config`、`getConfig()`。
- `src/context.ts`：`setRequestContext(ctx)`、`clearRequestContext()`、`getCurrentContext()`、`runWithContext(ctx, fn)`。`runWithContext` 可同步或返回 Promise，异步操作（包括其内部创建的定时器、事件监听器、缓存/数据库回调）必须看到同一 ctx。
- `src/logger.ts`：`logInfo(msg, fields?)`、`logError(msg, fields?)`。
- `src/errors.ts`：`AppError(message, code, status?, details?)`。交付的错误对象需带 `kind` 字段。
- `src/repository.ts`：回调导出 `findOrderById(db, id, cb)`、`insertOrder(db, input, cb)`、`updateOrderStatus(db, id, status, cb)`、`insertAuditEvent(db, event, cb)`，错误优先回调 `cb(err, result)`；新增 Promise 版本 `findOrderByIdAsync`、`insertOrderAsync`、`updateOrderStatusAsync`、`insertAuditEventAsync`。
- `src/cache.ts`：回调 `getCachedOrder(db, id, cb)`、`invalidateOrderCache(id?)`；新增 `getCachedOrderAsync(db, id)`。缓存键必须区分 tenantId 与 userId，并遵守 `CACHE_TTL_MS`。
- `src/http-client.ts`：回调 `fetchJson(url, cb[, options])`（旧两参数调用必须可用）；新增 `fetchJsonAsync(url, options?)`。`options` 可含 `signal`、`timeoutMs`、`method`、`headers`、`body`。2xx 解析为 `{status, headers, body}`；网络错误、超时、非 2xx reject `upstream`；`signal` 中止时尽快 reject。
- `src/events.ts`：`orderEvents`，状态变化发出 `order.paid` / `order.fulfilled`，事件对象 `{type, orderId, tenantId, userId, requestId}`。
- `src/order-service.ts`：回调 `createOrder(input, cb)`、`getOrder(id, cb)`、`payOrder(id, cb)`、`fulfillOrder(id, cb)`；新增 Promise 版 `createOrderAsync(input)`、`getOrderAsync(id)`、`payOrderAsync(id)`、`fulfillOrderAsync(id, options?)`，`options` 可含 `signal`、`upstreamUrl`、`timeoutMs`。输入为 `{customerEmail, amountCents, currency}`，tenant/user 取自当前上下文。
- `src/server.ts`：不导出也需保持路由行为。

## 日志约定

每行一个 JSON 对象（stdout/stderr），至少含 `level`、`msg`、`ts`；请求上下文内产生的日志还必须带当前 `requestId`、`tenantId`、`userId`，且不得被其他并发请求覆盖。至少保留以下 msg 及其关键字段：

- `http.request`：`method`、`route`、`status`、`durationMs`
- `request.error`：`route`、`code`、错误信息（error 级别）
- `context.echo`：`/api/context` 请求
- `service.order.get`：`orderId`
- `cache.lookup`：`orderId`、`hit`
- `cache.refresh`：`orderId`（来自定时器回调）
- `db.query`：`operation`、`table`、`durationMs`（可含 `orderId`）
- `http.client`：`method`、`url`、`status`、`durationMs`（失败/取消时 `status` 可为 0）
- `event.listener`：`type`、`action`、`orderId`（在异步定时器中记录）
- `timer.callback`：`action`、`orderId`（支付/履约成功后的定时器）

## 取消行为契约

- 客户端断开连接时，进行中的履约编排与下游 HTTP 调用必须收到 `AbortSignal` 并尽快取消（下游连接应在约 500ms 内关闭），之后不得再更新订单状态、写审计或发出状态事件。
- `fulfillOrderAsync(id, {signal})` 与 `fetchJsonAsync(url, {signal})` 也必须支持直接传入 `AbortSignal`；`signal` 已中止或中途中止时都应快速失败且不产生后续副作用。
- 数据库驱动不要求真正中断正在执行的语句，但中止后不得开启新的后续步骤。
- 正常未取消的请求行为不受影响。旧函数签名保持可调用。

## 现有测试

`test/baseline.test.mjs` 覆盖健康检查与基本订单流程、数据库表结构、顺序回调导出以及审计归属。保留该文件及其所有测试，不得删除或跳过。新增测试放在 `test/` 下，并确保 `npm test` 全绿。
