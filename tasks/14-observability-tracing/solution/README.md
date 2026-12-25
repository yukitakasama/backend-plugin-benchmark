# 参考解：请求级追踪、结构化日志与指标

- `overlay/src/logger.ts`：用 `AsyncLocalStorage` 保存 `{traceId, spanId, parentSpanId, flags}`，提供 `contextStorage` / `getContext`；`logInfo` / `logError` 输出单行 JSON（`ts`、`level`、`traceId`、`spanId`、`msg` 与上下文字段），并对 password/token/cookie/authorization/body/headers 等敏感字段递归脱敏。
- `overlay/src/metrics.ts`：无依赖的计数器与直方图注册表，生成 Prometheus 文本（`_bucket` 累计、`_sum`、`_count`、`+Inf`），标签键排序并转义。
- `overlay/src/orders.ts`：数据库查询记录 `db_query_duration_seconds{operation}`，保留 `db.query` 日志及 `orderId` 上下文（定时器回调中仍处于请求 ALS 上下文）。
- `overlay/src/upstream.ts`：出站 `fetch` 注入同 traceId、新 spanId 的 `traceparent`，记录 `http.client` 日志与 `http_client_requests_total` / `http_client_request_duration_seconds`（主机名与状态标签，不含 URL/query）。
- `overlay/src/server.ts`：每个请求解析 W3C `traceparent`（合法沿用 traceId，否则生成 traceId/spanId），在 `contextStorage.run` 中处理；所有响应带 `X-Trace-Id`；路由模板化（`/api/orders/:id`，未匹配 `unmatched`）；`GET /metrics` 输出 Prometheus 文本；访问日志按 traceId 的 SHA-256 哈希与 `LOG_SAMPLE_RATE` 采样（错误日志与指标不受影响）；访问日志不含 URL、query、头与请求体。
