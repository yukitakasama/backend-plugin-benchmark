# 03 · 请求日志与敏感字段脱敏

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 为 HTTP 服务实现请求日志中间件：每个请求生成或沿用合法的 `X-Request-Id`（合法为 1–128 个字符且仅含 `[A-Za-z0-9._-]`；缺失或不合法时生成 UUID），并在响应头 `X-Request-Id` 回传最终使用的值；该请求的所有日志（含错误日志）带同一 `requestId`、`method`、`path`（不含 query 的 pathname）、`status`、`durationMs` 和时间戳 `timestamp`（ISO 8601）。
- 日志统一写 stdout，且每一行都是单行 JSON（包括启动日志与错误日志）；日志对象顶层在存在 query 参数时包含脱敏后的 `query` 对象，在存在 JSON body 时包含脱敏后的 `body` 值（JSON 解析后的结构）。query 参数和 JSON body 中键名（不区分大小写、递归嵌套）属于 `password`、`token`、`accessToken`、`refreshToken`、`authorization`、`cookie`、`secret`、`apiKey` 的值替换为 `***`，保留敏感键名本身和其他字段。
- `Authorization`、`Cookie` 请求头不得出现在日志里；禁止记录原始请求体和响应体；错误日志也不能带出敏感值。
- 异步并发下 requestId 不得串到别的请求；日志写入失败（包括 stdout 写入抛出异常）不能导致请求失败或进程退出。
- 保持 seed README 中现有路由与测试辅助路由兼容。
