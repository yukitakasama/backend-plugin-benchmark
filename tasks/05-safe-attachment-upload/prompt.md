# 05 · 附件上传安全校验与去重

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）。工作区包含基线代码；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和公开行为兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 实现 `POST /api/attachments`，接收 `multipart/form-data` 单文件上传；文件字段名为 `file`，其他普通表单字段忽略。
- 仅接受 PNG、JPEG、PDF，类型必须按文件头魔数判断，不信任文件名扩展名和客户端 Content-Type；`contentType` 分别返回 `image/png`、`image/jpeg`、`application/pdf`。缺文件返回 400 `NO_FILE`、空文件返回 400 `EMPTY_FILE`、无法解析的 multipart（含缺少 boundary、空请求体、格式错误或缺少结束 boundary）返回 400 `INVALID_MULTIPART`；不支持的魔数返回 415 `UNSUPPORTED_TYPE`；超过 2MB（`2 * 1024 * 1024` 字节，等于上限允许）返回 413 `FILE_TOO_LARGE`；一次上传多个文件返回 400 `SINGLE_FILE_ONLY`。
- 边读边校验，超限立即中止，不得把超限请求完整缓存在内存或磁盘临时文件。
- 成功返回 201 和 `{"sha256":...,"size":...,"contentType":...}`；文件按内容 sha256 去重存放到 `<DATA_DIR>/uploads/<sha256>`（无扩展名，相同内容只存一份）；存储路径不得由上传文件名决定。`DATA_DIR` 默认 `./data`。
- 临时文件必须放在 `<DATA_DIR>` 内；失败请求和客户端断开的请求必须清理临时文件，成功落盘后也不得残留临时文件；响应返回的摘要与落盘文件一致；相同内容并发上传不得损坏文件。
- 上传接口的错误响应均为 JSON `{"code":"...","message":"..."}`；成功响应仅为上述 `{"sha256":...,"size":...,"contentType":...}`，不附加 `code`/`message`。写入等内部错误返回 500 `INTERNAL_ERROR`，message 为 `Internal server error`，不泄露堆栈。
