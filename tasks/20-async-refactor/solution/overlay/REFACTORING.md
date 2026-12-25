# 重构说明：异步化与请求上下文隔离

## 兼容层设计

所有旧的错误优先回调导出（`createOrder/getOrder/payOrder/fulfillOrder`、`findOrderById/insertOrder/updateOrderStatus/insertAuditEvent`、`getCachedOrder`、`fetchJson`）保持原签名可用，内部统一委托给新增的 Promise/async 实现，再由 `src/callback.ts` 中的 `deliverCallback` 把 Promise 结果转回回调。

`deliverCallback` 只给 Promise 挂一次 `then(onFulfilled, onRejected)`，因此错误优先回调恰好调用一次；回调通过 `queueMicrotask` 在 Promise 链之外调度，用户回调抛错不会被 Promise 吞掉或变成未处理的 rejection，也不会再次调用回调。同步校验错误发生在 async 函数内部时会转成 rejected Promise，再交给回调；因此回调调用方不会看到同步异常。旧回调与新的 `*Async` API 可以在同一进程、同一请求中混用。

## 上下文传递

`src/context.ts` 改为 `AsyncLocalStorage<RequestContext>`，移除了基线的模块级 `currentTenant/currentUser/currentRequestId` 可变变量；`config` 固定为只读对象，数据库连接仍按不可变连接池/单例方式保留在模块级。

`runWithContext(context, fn)` 通过 `storage.run` 绑定 requestId/tenantId/userId，Node 的定时器、Promise 回调、`EventEmitter` 监听器、缓存刷新定时器和旧的回调包装都会自动继承该存储。`getCurrentContext()` 在 `setTimeout`、缓存回调、数据库访问和事件监听器内返回发起请求的上下文，日志 `logInfo/logError` 自动带上当前上下文。`setRequestContext/clearRequestContext` 保留为兼容导出（基于 `enterWith`），新代码使用 `runWithContext`。旧接口和缓存键都会从上下文读取 tenant/user，缓存键包含 tenantId、userId 与订单 id，避免跨租户/跨用户命中。

## 错误分类与状态码映射

`src/errors.ts` 定义 `ErrorKind`：validation、notFound、conflict、upstream、unexpected。`AppError` 携带 `kind/code/status/details`，`classifyError` 把未知底层错误归为 unexpected 并保留 `cause`。映射关系：

- validation → HTTP 400，`VALIDATION_ERROR`（含 `details`）
- notFound → HTTP 404，`ORDER_NOT_FOUND`
- conflict → HTTP 409，`ORDER_ALREADY_PAID` / `ORDER_NOT_PAYABLE`
- upstream → HTTP 502，`UPSTREAM_ERROR`
- unexpected → HTTP 500，`INTERNAL_ERROR`，响应体固定 `{"code":"INTERNAL_ERROR","message":"Internal server error"}`，不输出栈或内部 message

repository 与 http-client 的底层错误先被分类，服务层再统一包装后通过 Promise reject 或旧回调交付；HTTP 层使用同一套映射，`/api/_boom` 也走 unexpected 路径。回调包装不会产生未处理的 Promise rejection。

## 取消传播

HTTP 请求进入 `runWithContext` 时为每个请求创建 `AbortController`，`res.on('close')` 在响应尚未结束时中止它；`POST /api/orders/:id/fulfill` 把 `signal` 传给 `fulfillOrderAsync`，后者传给 `fetchJsonAsync`。下游请求使用 `AbortSignal.any` 合并调用方信号与超时信号；中止时 fetch 立即 reject，服务层在下游调用前后检查 `signal.aborted`，中止后不再更新订单、写审计或发出状态事件。

`fetchJsonAsync(url, {signal})` 与 `fulfillOrderAsync(id, {signal})` 也支持直接传入 AbortSignal，已中止的信号不会发起下游请求。SQLite 语句不要求中断，但中止后不会开启新的后续步骤。正常未取消的请求保持原行为。

## 旧调用方迁移路径

1. 先保持现网调用方不变：旧回调导出仍然可用，升级期间无需一次性修改所有调用点。
2. 新代码优先使用 `*Async` API 并配合 `await`/`try...catch`；请求入口使用 `runWithContext` 或 HTTP 中间件自动建立上下文。
3. 逐步把回调调用替换为 Promise：`createOrder(input, cb)` → `createOrderAsync(input)`，`fulfillOrder(id, cb)` → `fulfillOrderAsync(id, { signal })`，`fetchJson(url, cb)` → `fetchJsonAsync(url)`。
4. 需要取消的长请求把 AbortSignal 从 HTTP 层或调用方传入；需要分类错误时按 `error.kind` 处理，同时继续使用既有 `error.code`。
5. 迁移完成后保留兼容层，避免回滚期间再次破坏旧调用方；测试同时覆盖回调与 Promise 两条路径。
