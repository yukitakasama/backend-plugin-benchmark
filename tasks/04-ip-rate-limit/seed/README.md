# 任务种子仓库：公开 API 服务（限流基线）

环境：Node.js 24，直接运行 TypeScript（无编译步骤）。本题服务不依赖数据库。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：
  - `PORT`（默认 3000）、`HOST`（默认 127.0.0.1）；
  - `RATE_LIMIT_MAX`（默认 60）：每个 IP 每个固定窗口内允许的请求数；
  - `RATE_LIMIT_WINDOW_MS`（默认 60000）：固定窗口长度（毫秒），窗口从该 IP 的当前窗口内第一个请求起算；
  - `RATE_LIMIT_CLEANUP_MS`（默认 60000）：过期 IP 记录清理周期（毫秒）；
  - `TRUST_PROXY`（默认 0）：仅当值为 `"1"` 时信任 `X-Forwarded-For`。
- 错误响应统一为 `{"code":"...","message":"..."}`；`GET /healthz` 返回 `200 {"status":"ok"}`，不计入限流。

## 现有路由

- `GET /api/ping`：返回 `200 {"ok":true}`；属于公开 API（`/api/*`），应受默认限流。
- `POST /api/echo`：接收 JSON body 并原样返回 `200`；非法 JSON 返回 `400 {"code":"INVALID_JSON","message":"..."}`；属于公开 API，应受默认限流。
- `GET /api/_rate-limit/state`：测试诊断路由，返回 `200 {"trackedIps":number,"max":number,"windowMs":number,"trustProxy":boolean}`，其中 `trackedIps` 是限流器当前保留的 IP 记录数；该路由不计入限流，请保留并如实反映限流器状态。
- `GET /healthz`：健康检查，不计入限流。

基线尚未实现限流：所有响应都没有 `X-RateLimit-*` 头，也不会返回 429。

## 目标限流契约（题目要求）

- 对公开 API（`/api/*`，排除诊断路由 `/api/_rate-limit/state`）限流，`/healthz` 不计入。每个 IP 使用固定窗口：窗口从该 IP 当前窗口的第一个请求起算，到点重置。
- 每个受限响应（含 429）带 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`（窗口重置的 Unix 秒级时间戳，向上取整）；允许的请求剩余额度递减，被拒绝的请求剩余为 0。
- 超限返回 429 `{"code":"RATE_LIMITED","message":"..."}`，带 `Retry-After`（秒，向上取整，至少 1）；被拒绝的请求不消耗额度。
- 默认取 socket 地址作为 IP；仅当 `TRUST_PROXY=1` 时信任 `X-Forwarded-For` 中最左侧第一个合法 IP（IPv4 或 IPv6，跳过非法项）；头缺失、为空或没有合法 IP 时回退到 socket 地址。
- 并发请求下不得超发，不同 IP 互不影响；过期 IP 记录按 `RATE_LIMIT_CLEANUP_MS` 周期清理，不能只增不减，也不能只依赖同一 IP 再次访问才清理。
- `GET /api/_rate-limit/state` 的 `trackedIps` 必须如实反映限流器当前保留的 IP 条目数。
