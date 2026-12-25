# 01 · 用户注册校验与统一错误响应

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 现有服务已有 `POST /api/users`。为它补齐输入校验、统一错误响应和并发安全：
- 请求必须是 JSON：`Content-Type` 非 `application/json` 返回 415 `UNSUPPORTED_MEDIA_TYPE`；JSON 解析失败返回 400 `INVALID_JSON`。
- 字段（三者都必须为 JSON 字符串）：`name`（去首尾空白后 1–50 字符且非空）、`email`（合法邮箱格式、最多 254 字符，存储时转小写）、`password`（8–72 字符，至少各含一个字母和一个数字）。校验失败返回 400，响应体统一为 `{"code":"VALIDATION_ERROR","message":"...","details":[{"field":"email","reason":"..."}]}`。
- 邮箱全局唯一且比较时不区分大小写；重复返回 409 `EMAIL_TAKEN`。并发注册同一邮箱时最多一个成功。
- 成功返回 201、响应头 `Location: /api/users/<id>`，响应体只有 `{"id":...,"name":...,"email":...}`；绝不返回密码或哈希。密码使用加盐慢哈希存储。
- 未捕获异常统一返回 500 `{"code":"INTERNAL_ERROR","message":"Internal server error"}`，不泄露堆栈；异常不能让进程挂起或让响应悬挂。
