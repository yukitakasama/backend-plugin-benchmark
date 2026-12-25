# 参考解：异步化与上下文隔离重构

- `overlay/src/context.ts`：改用 `AsyncLocalStorage`，保留旧的上下文导出，移除模块级可变请求状态。
- `overlay/src/errors.ts`：统一 validation/notFound/conflict/upstream/unexpected 分类、状态码映射与 `kind` 字段。
- `overlay/src/callback.ts`：Promise → 错误优先回调桥接，回调最多一次、不产生未处理 rejection。
- `overlay/src/repository.ts` / `src/cache.ts` / `src/http-client.ts`：新增 `*Async` 实现与旧回调兼容包装；缓存按 tenant/user 隔离；HTTP 客户端支持超时与 AbortSignal。
- `overlay/src/order-service.ts`：业务编排异步化，校验/冲突/上游错误分类，取消后不再产生后续副作用。
- `overlay/src/server.ts`：请求上下文入口、错误映射、客户端断开取消传播、结构化访问日志。
- `overlay/REFACTORING.md`：兼容层、上下文、错误映射、取消传播与迁移路径说明。
- `overlay/test/refactor.test.mjs`：覆盖回调/Promise 混用、错误矩阵、上下文隔离、取消与无未处理 rejection 的新增测试。
