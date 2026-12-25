# 20 · 大型后端服务异步化与上下文隔离重构

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 种子仓库是一个多模块订单服务（routes → service → repository → cache → HTTP client），存在回调风格 API、模块级可变请求状态（如 `currentTenant`、`currentUser`、全局 config/DB 句柄）、错误传播不一致和异步上下文丢失。请在以下约束下重构：
- 兼容性：HTTP 路由、方法、参数、状态码、响应 JSON 结构、公开模块导出签名（函数名、参数、回调签名/返回类型）和数据库 schema 必须保持向后兼容；只能新增可选参数/新增导出，不能删除或改坏旧导出、路由或 schema。
- 异步化：内部改为 Promise/async-await；为旧回调式公共 API 保留兼容包装。旧调用方（错误优先回调）与新 Promise/async 调用方必须能在同一进程工作；错误不得被吞、回调不得调用两次。
- 请求上下文隔离：消除模块级可变请求状态，用 AsyncLocalStorage 或显式传参携带 requestId、tenantId、userId、logger 等；并发请求绝不串租户/用户；定时器、事件监听器、缓存回调、数据库回调中上下文不丢失；不可变配置/连接池可以保留在模块级。
- 错误处理：统一错误分类（validation/notFound/conflict/upstream/unexpected）及其到 HTTP 状态码/错误体的映射；保持现有公开错误码和状态码不变；底层错误能正确传播；不得产生未处理的 Promise rejection；同步抛错和异步 reject 都能正确交付给旧回调。
- 取消传播：HTTP 客户端断开时，进行中的下游调用/编排收到 AbortSignal 并停止或取消，不再产生后续副作用；旧函数签名保持兼容，可新增可选 AbortSignal 参数；数据库驱动不要求真正中断，但不得再开启新的后续步骤。
- 测试：新增覆盖回调与 Promise 混用、错误映射矩阵、并发多租户隔离、定时器/回调上下文保持、取消传播、无未处理 rejection；不得删除或跳过原有测试。`npm run typecheck` 和现有测试必须全部通过。
- 新增 `REFACTORING.md`：兼容层设计、上下文传递方式、错误映射、取消传播和旧调用方迁移路径。

## 公开契约（必须与以下约定一致）

### 运行与配置

- 保持 `npm start`（node src/server.ts）、`npm run dev`、`npm run typecheck`、`npm test`。`npm test` 运行 `test/` 下全部 `*.test.mjs`。
- 环境变量：`PORT`、`HOST`、`DB_PATH`、`UPSTREAM_URL`、`UPSTREAM_TIMEOUT_MS`、`CACHE_TTL_MS`，默认值与 seed README 一致。
- 启动时建表；`openDb/migrate/initDb/getDb` 签名保持可用。直接导入模块时，调用方可通过 `initDb(dbPath)` 指向临时数据库，服务函数使用 `getDb()`。

### 请求上下文与响应

- 请求头 `x-request-id`（缺省生成 UUID）、`x-tenant-id`（缺省 `public`）、`x-user-id`（缺省 `anonymous`）组成请求上下文；每个响应必须回显 `x-request-id` 响应头。
- 上下文必须覆盖 `service → repository → cache → 定时器/事件监听器 → 旧回调` 全链路：`getCurrentContext()` 在上述异步回调中仍返回发起请求的 `requestId/tenantId/userId`；日志中同样如此。
- `runWithContext(ctx, fn)` 保持现有签名（可同步或返回 Promise），内部创建的定时器、事件监听器、缓存/数据库回调和旧回调都必须看到该 ctx；同一进程中不同上下文并发时互不覆盖。
- `context.ts` 中保留 `setRequestContext`、`clearRequestContext`、`getCurrentContext`、`runWithContext` 导出；但不得再用模块级可变请求变量承载并发请求。
- `GET /api/context` 返回 `{"requestId":...,"tenantId":...,"userId":...,"route":"/api/context"}` 并记录 `context.echo`。
- 订单只对当前上下文的 tenantId + userId 可见：跨租户或跨用户读取/支付/履约按 `404 ORDER_NOT_FOUND` 处理；缓存键也必须区分 tenantId + userId。

### HTTP 路由与错误映射

- 保持路由：`GET /healthz`、`GET /api/context`、`GET /api/_boom`、`POST /api/orders`、`GET /api/orders/:id`、`POST /api/orders/:id/pay`、`POST /api/orders/:id/fulfill`；未知路由 `404 {"code":"NOT_FOUND","message":"Not found"}`。
- 订单响应字段保持：`id`、`tenantId`、`userId`、`customerEmail`、`status`、`amountCents`、`currency`、`createdAt`、`updatedAt`。创建时邮箱 trim + 小写、币种转大写。
- 错误分类与映射：`validation → 400 VALIDATION_ERROR`（含 `details:[{field,reason}]`）、`notFound → 404 ORDER_NOT_FOUND`、`conflict → 409 ORDER_ALREADY_PAID/ORDER_NOT_PAYABLE`、`upstream → 502 UPSTREAM_ERROR`、`unexpected → 500`（HTTP 响应体只有 `{"code":"INTERNAL_ERROR","message":"Internal server error"}`，不得泄露堆栈或内部 message）。`GET /api/_boom` 必须走意外的 `unexpected` 映射。
- 支付仅允许 `pending`：已 `paid` 返回 `409 ORDER_ALREADY_PAID`，其他不可支付状态返回 `409 ORDER_NOT_PAYABLE`。履约仅允许 `paid`，否则 `409 ORDER_NOT_PAYABLE`。失败的下游调用不得改变订单状态、写审计或发事件。
- 通过旧回调交付的错误和通过 Promise reject 交付的错误必须是同一类错误对象：`Error` 实例并带 `kind`（`validation/notFound/conflict/upstream/unexpected`）及既有 `code`；旧回调必须恰好调用一次，且同步抛错或异步 reject 都不能让旧回调调用方看到同步异常。
- 所有公开模块导出保持兼容，并新增以下 Promise/异步 API（命名固定）：
  - repository：`findOrderByIdAsync(db, id)`、`insertOrderAsync(db, input)`、`updateOrderStatusAsync(db, id, status)`、`insertAuditEventAsync(db, event)`。
  - cache：`getCachedOrderAsync(db, id)`；旧 `getCachedOrder(db, id, cb)`、`invalidateOrderCache(id?)` 保留。
  - http-client：`fetchJsonAsync(url, options?)`；旧 `fetchJson(url, cb)` 保持两参数可用（可新增可选第三参数 options）。`options` 含 `signal`、`timeoutMs`、`method`、`headers`、`body`；2xx resolve `{status, headers, body}`，网络错误/超时/非 2xx reject `upstream`，signal 中止时快速 reject。
  - order-service：`createOrderAsync(input)`、`getOrderAsync(id)`、`payOrderAsync(id)`、`fulfillOrderAsync(id, options?)`；旧 `createOrder/getOrder/payOrder/fulfillOrder` 回调签名保留。`options` 可含 `signal`、`upstreamUrl`、`timeoutMs`。
  - 其余既有导出（`AppError`、`orderEvents`、`logInfo/logError`、`toOrderView` 等）保持签名或向后兼容扩展。

### 日志

- 每行一个 JSON 对象，含 `level`、`msg`、`ts`；在请求上下文中的日志还必须带当前 `requestId/tenantId/userId`，不同并发请求互不污染。
- 保留消息名与关键字段：`http.request`（method/route/status/durationMs）、`request.error`（route/code/error）、`context.echo`、`service.order.get`（orderId）、`cache.lookup`（orderId/hit）、`cache.refresh`（orderId，来自定时器）、`db.query`（operation/table/durationMs）、`http.client`（method/url/status/durationMs）、`event.listener`（type/action/orderId，来自监听器内的异步定时器）、`timer.callback`（action/orderId，支付/履约成功后的定时器）。
- 审计表 `audit_events` 的写入必须归属正确：成功读取写 `order.viewed`，创建/支付/履约分别写 `order.created/order.paid/order.fulfilled`，并带对应 `tenant_id/user_id/request_id/order_id`。

### 取消传播

- HTTP 客户端断开连接（连接关闭且响应尚未完成）时，进行中的履约编排与下游 HTTP 调用收到 `AbortSignal` 并尽快取消；下游在约 500ms 内观察到连接关闭，之后不得再更新订单、写审计或发事件。
- `fulfillOrderAsync(id, {signal})` 与 `fetchJsonAsync(url, {signal})` 必须直接支持 `AbortSignal`；`signal` 已中止或中途中止时都应快速失败且无后续副作用；正常请求不受影响。数据库语句不要求中断，但中止后不得开启新的后续步骤。
- 不得产生未处理的 Promise rejection（包括回调兼容包装内部）。

### 文档与测试

- 必须新增根目录 `REFACTORING.md`，说明兼容层设计（旧回调与 Promise 如何共存、回调只调用一次/无泄漏）、上下文传递方式（AsyncLocalStorage/显式传参、定时器/事件/缓存/数据库回调）、错误分类与状态码映射、取消传播、以及旧调用方迁移路径。文档需覆盖上述五个主题。
- 保留 `test/baseline.test.mjs` 的全部现有测试且不得跳过；在 `test/` 下新增覆盖回调与 Promise 混用、错误映射矩阵、并发多租户隔离、定时器/事件/缓存/数据库回调上下文保持、取消传播、无未处理 rejection 的测试，并让 `npm test` 全部通过。
