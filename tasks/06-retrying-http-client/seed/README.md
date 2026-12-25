# 种子仓库：带超时与退避的 HTTP 客户端重试

这是一个 Node.js 24 + TypeScript（直接运行，无编译步骤）项目，不依赖外部运行时包，也没有数据库或 HTTP 服务。

## 运行方式

- 运行类型检查：`npm run typecheck`
- 可选的演示入口：`npm start -- <url>`（等价于 `node src/cli.ts <url>`），默认调用 `requestWithRetry(url)` 并打印状态码和响应体。
- 测试会直接导入 `src/http-client.ts`，请保留该路径和导出。

## 现有模块

- `src/http-client.ts` 导出 `requestWithRetry(url, options?)` 和类型 `RequestWithRetryOptions`、`RetryResponse`。
- 基线实现只执行一次 `fetch`（无超时、无重试），并对非 2xx 也不拒绝；请按题目要求补全。
- `src/cli.ts` 是演示用途的 CLI，不影响库行为。

## 契约细节

- `url` 可为 `string` 或 `URL`；`options` 可省略。默认值：`timeoutMs=3000`、`maxAttempts=3`、`backoffBaseMs=200`、`backoffMaxMs=1000`；`fetchImpl` 默认是全局 `fetch`。
- 返回值：`{ status: number, headers: Headers, body: string }`，其中 `body` 是完整响应体文本；`headers` 保留响应头（可调用 `headers.get(...)`）。
- 每次尝试（发起 `fetch` 到读完整个响应体）单独计时，`timeoutMs` 覆盖读响应体阶段；单次尝试超时或调用方 abort 时必须中止该次请求并关闭对应连接，不能留下仍在运行的计时器或连接。
- 重试条件：网络错误、单次尝试超时、HTTP 5xx、HTTP 429。其他非 2xx（包括 3xx 和其他 4xx）不重试，立即拒绝。
- 最终只有状态码 2xx 才 resolve；重试次数用尽或不可重试的 HTTP 状态都以错误拒绝。
- 第 n 次失败后（n 从 1 开始）等待 `0` 到 `min(backoffBaseMs * 2^(n-1), backoffMaxMs)` 毫秒之间的随机时长再发起下一次尝试（不限定随机源，例如 `Math.random() * cap`）。等待期间收到调用方 abort 必须立刻拒绝且不再发起尝试。
- 拒绝值必须是 `Error` 实例，并带有可读属性：`kind` 取 `timeout` / `network` / `http` / `aborted`；`kind === 'http'` 时 `status` 为对应 HTTP 状态码（数字），其他 kind 不要求 `status`。`message` 可读。
- 调用方传入的 `AbortSignal` 在尝试中或退避等待中 abort 时，必须尽快以 `kind='aborted'` 拒绝；已 abort 的信号在调用时直接拒绝且不发起请求。abort 后不得继续尝试，也不得留下仍在运行的计时器或连接。
