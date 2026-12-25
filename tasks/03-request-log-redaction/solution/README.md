# 参考解：请求日志与敏感字段脱敏

- 新增 `src/redact.ts`：按不区分大小写的敏感键集合（`password`、`token`、`accessToken`、`refreshToken`、`authorization`、`cookie`、`secret`、`apiKey`）递归遍历对象与数组，把敏感键的值替换为 `***`，保留键名与其他字段。
- 新增 `src/logger.ts`：`writeLog` 把对象序列化成单行 JSON 后用 `process.stdout.write` 写出，并全程 try/catch；模块加载时监听 `process.stdout` 的 `error` 事件，避免日志写入失败导致请求失败或进程退出。
- `src/server.ts` 的请求处理：
  - 每个请求独立解析/生成 `X-Request-Id`（合法输入为 1–128 个 [A-Za-z0-9._-] 字符，否则 `randomUUID()`），立刻设置到响应头，并把 requestId、method、path、开始时间等保存在本次请求的闭包/局部变量中，不共享全局可变状态，因此并发请求不会串号。
  - 请求体只在处理时读取一次；仅在 Content-Type 为 JSON 且解析成功时，把脱敏后的解析结果写入日志的 `body`；query 用 `URLSearchParams` 转对象后脱敏写入 `query`；原始请求体、响应体以及 Authorization/Cookie 请求头不进入日志。
  - 响应 finish 时输出一条日志：`timestamp`、`requestId`、`method`、`path`、`status`、`durationMs`，5xx 时 `level: "error"` 并只附带受控的 `error` 名称，不把未脱敏的异常消息写进日志；异常统一返回 500 `INTERNAL_ERROR`。
