# 14 · 请求级追踪、结构化日志与指标

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 为现有服务实现轻量可观测性；不接外部监控服务，不新增重型依赖。
- 入站解析 W3C `traceparent`（`00-<traceId32hex>-<spanId16hex>-<flags2hex>`）：合法则沿用 traceId 与该 parent；否则生成新的 traceId/spanId。生成的 traceId 为 32 位、spanId 为 16 位小写十六进制且不得全零；日志中的 `traceId`/`spanId` 也须为对应长度的小写十六进制。用 `AsyncLocalStorage` 在异步调用、定时器、数据库回调、缓存回调之间传播上下文。响应头返回 `X-Trace-Id`。
- 应用日志改为单行 JSON，包含 `ts`、`level`、`traceId`、`spanId`、`msg` 及上下文字段。出站 HTTP 请求自动带合法 `traceparent`（同 traceId、新 spanId）。日志不得输出密码、token、cookie、Authorization、原始 body。
- 访问日志采样：环境变量 `LOG_SAMPLE_RATE`（0–1，默认 1），按 traceId 的确定性哈希决定是否输出访问日志（只依赖 traceId，与进程启动时间/随机种子无关，重启后同一 traceId 结果一致）；`0` 不输出任何访问日志、`1` 每个请求都输出；错误日志和指标不受采样影响。
- `GET /metrics` 返回 Prometheus 文本格式，至少包含：`http_requests_total{method,route,status}`；`http_request_duration_seconds` 直方图（含 `_bucket`/`_sum`/`_count`，桶合理）；`db_query_duration_seconds`（计数/直方图，按 operation 区分）；出站 HTTP 请求计数与耗时。
- 指标标签不得包含原始 URL/path、query、userId、traceId 等高基数字段；路由标签使用模板（如 `/api/orders/:id`），未匹配路由用 `unmatched`。
- 必须修复异步/定时器/回调中的 trace 丢失，保证并发请求的日志与指标不串。

## 种子契约（须保持兼容）

- 种子已有路由与日志点见 `README.md`：`GET /healthz`、`GET /api/orders`、`POST /api/orders`、`GET /api/orders/:id`（缓存 + 定时器回调 + 数据库回调）、`GET /api/upstream`（向 `UPSTREAM_URL` 发一次出站 GET）、`GET /api/boom`（抛错）、`GET /metrics`。`src/logger.ts` 的 `logInfo`/`logError` 为现有日志入口；改造成 JSON 日志后仍须保留 `http.request`、`db.query`、`cache.refresh`、`http.client`、`request.error` 这些 `msg`，并且这些日志（包括定时器回调和数据库回调中的日志）都要带当前请求的 `traceId`；错误日志的 `level` 为 `error`。
- 指标名与标签契约：`http_requests_total{method,route,status}`（计数器）；`http_request_duration_seconds`（`method`、`route`、`status` 标签的直方图）；`db_query_duration_seconds`（`operation` 标签取 SQL 主操作小写，如 `select`、`insert`，直方图）；出站 `http_client_requests_total{method,host,status}` 与 `http_client_request_duration_seconds`（同标签直方图），其中 `host` 取 URL 的 host（主机名加显式端口，如 `127.0.0.1:4001`，不含协议、路径、query），出站日志 `http.client` 的 `host` 字段与之一致。直方图须输出 `_bucket`（含 `le` 标签与 `+Inf`）、`_sum`、`_count`，桶为累计计数。`GET /metrics` 返回 `text/plain` Prometheus 文本。
- `GET /api/orders/:id` 的路由标签为 `/api/orders/:id`；其余路由按 README 中的路径；未匹配路由用 `unmatched`。日志/指标中不得出现原始 URL、query 值、敏感头或原始请求体。
- 响应头 `X-Trace-Id` 对每个响应（含错误响应与 `/metrics`）返回当前 traceId。
