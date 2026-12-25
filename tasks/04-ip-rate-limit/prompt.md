# 04 · 按 IP 固定窗口限流

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 实现可复用的限流中间件并应用到公开 API（`/api/*`，排除诊断路由 `/api/_rate-limit/state`；`/healthz` 不计入）：默认每 IP 每 60 秒最多 60 个请求（固定窗口）；窗口从该 IP 当前窗口内第一个请求起算，到点重置。上限、窗口和清理周期可用环境变量覆盖，默认值见 seed README：`RATE_LIMIT_MAX`（60）、`RATE_LIMIT_WINDOW_MS`（60000）、`RATE_LIMIT_CLEANUP_MS`（60000）。
- 每个受限响应（含 429）带 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`（窗口重置的 Unix 秒级时间戳，向上取整）；允许的请求剩余额度递减，被拒绝请求剩余为 0。
- 超限返回 429 `{"code":"RATE_LIMITED","message":"..."}`，带 `Retry-After`（秒，向上取整，至少 1）；被拒绝的请求不消耗额度。
- IP 识别：默认取 socket 地址；仅当 `TRUST_PROXY=1` 时信任 `X-Forwarded-For` 最左第一个合法 IP（IPv4 或 IPv6，按逗号分隔从左向右找并跳过非法项）；头不存在、为空或没有合法 IP 时回退到 socket 地址。
- 并发请求下不得超发；不同 IP 互不影响；过期 IP 记录需按 `RATE_LIMIT_CLEANUP_MS` 周期清理（不能只增不减，也不能只依赖同一 IP 再次访问才清理）。
- 保留 seed 中的测试诊断路由 `GET /api/_rate-limit/state`：`trackedIps` 必须如实反映限流器当前保留的 IP 条目数，`max`、`windowMs`、`trustProxy` 反映当前配置。
