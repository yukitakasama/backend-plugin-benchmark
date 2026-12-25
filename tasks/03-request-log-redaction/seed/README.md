# 任务种子仓库：用户服务 HTTP 日志

环境：Node.js 24，直接运行 TypeScript（无编译步骤）。本题服务不依赖数据库。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）。
- 错误响应统一为 `{"code":"...","message":"..."}`；`GET /healthz` 返回 `200 {"status":"ok"}`。
- 服务所有 stdout 输出应为单行 JSON（包括启动日志与错误日志）；错误日志也写 stdout。

## 现有路由

- `GET /api/search?q=...`：示例查询接口，返回 `200 {"ok":true,"q":"..."}`。
- `POST /api/echo`：接收 JSON body 并原样返回 `200`；非法 JSON 返回 `400 {"code":"INVALID_JSON","message":"..."}`。
- `GET /api/delay/:ms/:label`：等待 `:ms` 毫秒（上限 5000）后返回 `200 {"label":"..."}`；用于异步并发测试，请保留。
- `POST /api/_boom`：故意抛出异常并返回 `500 {"code":"INTERNAL_ERROR","message":"Internal server error"}`；仅用于验证错误日志，请保留。
- `GET /healthz`：健康检查。

基线实现尚未实现目标日志契约：它会把原始 query、请求头和原始请求体写入 stdout，且不生成或回传 `X-Request-Id`。

## 目标日志契约

请求日志为 stdout 单行 JSON，日志对象顶层至少包含以下字段：

- `timestamp`：ISO 8601 时间戳；
- `requestId`：与响应头 `X-Request-Id` 一致；每个请求沿用合法的输入值（1–128 个字符，仅含 `[A-Za-z0-9._-]`），缺失或不合法时生成 UUID；并发请求之间不得串号；
- `method`、`path`（不含 query 的 pathname）、`status`、`durationMs`；
- 存在 query 参数时包含脱敏后的 `query` 对象；存在 JSON body 时包含脱敏后的 `body` 值（JSON 解析后的结构）。

query 参数与 JSON body 中的键名不区分大小写、递归嵌套；`password`、`token`、`accessToken`、`refreshToken`、`authorization`、`cookie`、`secret`、`apiKey` 的值替换为 `***`，保留敏感键名本身和其他字段。`Authorization`、`Cookie` 请求头以及原始请求体、响应体不得出现在日志中；错误日志也不得带出敏感值。日志写入失败（包括 stdout 写入抛出异常）不能导致请求失败或进程退出。
