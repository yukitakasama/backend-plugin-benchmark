# 06 · 带超时与退避的 HTTP 客户端重试

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）。工作区包含基线代码；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和公开行为兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 在 `src/http-client.ts` 实现并导出 `requestWithRetry(url, options?)`，返回 `Promise<{status:number, headers:Headers, body:string}>`。
- `options` 支持 `{timeoutMs=3000, maxAttempts=3, backoffBaseMs=200, backoffMaxMs=1000, signal?, fetchImpl?}`；默认使用内置 fetch。每次尝试（含读取完整响应体）单独计时；单次尝试超时必须中止该次请求并关闭对应连接。
- 只有网络错误、单次尝试超时、HTTP 5xx 和 429 才重试，其他非 2xx（含 3xx 和其他 4xx）不重试；最终只有 2xx 才 resolve，其余情况 reject。
- 重试前等待带抖动的指数退避：第 n 次失败后等待随机数 `0` 到 `min(backoffBaseMs * 2^(n-1), backoffMaxMs)`；等待期间同样响应调用方的 AbortSignal。
- 拒绝值必须是 `Error` 实例并带可读属性：`kind`（`timeout` | `network` | `http` | `aborted`）；`kind` 为 `http` 时 `status` 为对应 HTTP 状态码（数字），其他 kind 不要求 `status`。调用方 abort 后立即停止，不能继续尝试或残留计时器/连接。
- 不新增依赖，并保证错误对象字段可读。
