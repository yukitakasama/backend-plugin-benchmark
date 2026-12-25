# 任务种子仓库：附件上传服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤）。本任务不使用 SQLite。

## 运行

- `npm start` 启动 HTTP 服务；`npm run dev` 与 `npm start` 相同；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DATA_DIR`（数据目录，默认 `./data`，测试会把它设为临时目录）。
- 启动后 `GET /healthz` 返回 `200 {"status":"ok"}`。

## 现有路由

- `GET /healthz`：健康检查。
- `POST /api/attachments`：基线仅返回 `501 {"code":"NOT_IMPLEMENTED","message":"..."}`，待实现。
- 其他路径返回 `404 {"code":"NOT_FOUND","message":"Not found"}`。

## 上传契约

- 请求为 `multipart/form-data`，文件字段名为 `file`；其他普通表单字段忽略。
- 支持的类型与文件头魔数：PNG `89 50 4E 47 0D 0A 1A 0A`（`image/png`）、JPEG `FF D8 FF`（`image/jpeg`）、PDF `25 50 44 46 2D`（`application/pdf`）。类型只按内容魔数判断，忽略上传文件名和客户端声明的文件 Content-Type。
- 大小上限 `2 * 1024 * 1024` 字节（等于上限允许，超过才拒绝）。
- 成功响应：`201`，JSON 为 `{"sha256":"<hex>","size":<number>,"contentType":"<type>"}`。
- 去重落盘：文件存到 `<DATA_DIR>/uploads/<sha256>`（无扩展名），文件名只由内容摘要决定；相同摘要只保留一个文件。
- 临时文件必须放在 `<DATA_DIR>` 内（建议 `<DATA_DIR>/tmp/`），失败、超限或客户端断开后不得残留；成功落盘后也不得保留临时文件。
- 上传接口的错误响应均为 JSON：`{"code":"...","message":"..."}`；成功响应仅为 `{"sha256":"<hex>","size":<number>,"contentType":"<type>"}`，不附加 `code`/`message`。错误码约定：缺文件 `400 NO_FILE`、空文件 `400 EMPTY_FILE`、无法解析的 multipart（缺少 boundary、空请求体、格式错误或缺少结束 boundary）`400 INVALID_MULTIPART`、魔数不支持 `415 UNSUPPORTED_TYPE`、超限 `413 FILE_TOO_LARGE`、多个文件 `400 SINGLE_FILE_ONLY`、内部写入失败 `500 INTERNAL_ERROR`（message 为 `Internal server error`）。
- 服务必须边读边解析、边校验、边写临时文件；超过 2MB 时要立即停止处理并返回 413，不能等请求结束后再判断，也不能把整个超限请求缓存在内存或磁盘。
