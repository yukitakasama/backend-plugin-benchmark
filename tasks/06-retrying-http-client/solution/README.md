# 参考解：带超时与退避的 HTTP 客户端重试

- `src/http-client.ts` 用 `AbortController` + `AbortSignal.any` 把调用方信号和单次尝试超时合并；超时覆盖 `fetch` 与 `res.text()` 整体，超时后 abort 会关闭在途连接。
- 用显式 `Promise` 竞赛实现单次尝试：即使注入的 `fetchImpl` 不响应 abort，超时/调用方 abort 也能立即 settle，并清理计时器与事件监听。
- 主循环只对网络错误、超时、5xx、429 重试；其他非 2xx 立即以 `kind='http'` + `status` 拒绝。
- 退避等待是可 abort 的定时器，abort 时清除计时器并以 `kind='aborted'` 拒绝，不再发起后续尝试。
- 错误统一为 `RequestRetryError extends Error`，带可读的 `kind` 与（http 类的）`status`。
