# 参考解：服务优雅关闭

- `src/server.ts` 维护 `shuttingDown` / `inFlight` 状态并注册 `SIGTERM`、`SIGINT` 处理器。
- 首次信号进入 draining：置标志、`server.closeIdleConnections()` 关闭空闲 keep-alive；正在等待的慢请求继续完成。不立即 `server.close()`，因此新连接仍可收到 503（`Connection: close`）。
- 每个请求在开始时计入 `inFlight`，响应 `finish`/`close` 时减一；draining 期间归零就以退出码 0 结束。
- `SHUTDOWN_TIMEOUT_MS` 到点或 draining 期间再次收到信号时，`exitNow(1)` 先 `closeAllConnections()` 强制断开在途连接，再以退出码 1 结束。
- 所有退出路径统一走 `exitNow`：关闭监听与连接、调用现有 `cleanup()`（用 `cleaned` 保证恰好一次）、`process.exit(code)`。
