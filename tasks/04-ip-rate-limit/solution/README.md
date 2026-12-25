# 参考解：按 IP 固定窗口限流

- 新增 `src/config.ts`：从 `RATE_LIMIT_MAX`（默认 60）、`RATE_LIMIT_WINDOW_MS`（默认 60000）、`RATE_LIMIT_CLEANUP_MS`（默认 60000）、`TRUST_PROXY`（仅 `"1"` 时为真）读取配置。
- 新增 `src/rateLimit.ts`：`FixedWindowRateLimiter` 用 `Map<ip, {count, resetAt}>` 维护每个 IP 的固定窗口；`check(ip)` 同步执行，保证单进程并发下不超发：记录不存在或已过 `resetAt` 时新建窗口（`resetAt = now + windowMs`），达到 `max` 时拒绝且不增加计数，否则计数 +1 并返回剩余额度；`setInterval` 按 `cleanupMs` 周期删除已过期条目（`unref` 避免阻止退出）；`size()` 暴露当前条目数。
- `src/server.ts`：
  - 对 `/api/*` 限流，`/healthz` 与诊断路由 `/api/_rate-limit/state` 豁免。
  - 客户端 IP 默认取 `req.socket.remoteAddress`；`TRUST_PROXY=1` 时从左到右扫描 `X-Forwarded-For`，取第一个 `net.isIP()` 合法的 IP，找不到（或头缺失）则回退 socket 地址。
  - 每个受限响应（含 429）设置 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`（`Math.ceil(resetAt / 1000)`）；超限时额外设置 `Retry-After`（`max(1, ceil((resetAt - now)/1000))`）并返回 429 `RATE_LIMITED`。
  - 诊断路由返回 `{trackedIps: limiter.size(), max, windowMs, trustProxy}`。