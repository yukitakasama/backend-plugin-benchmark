# 02 · 事件列表游标分页

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 为 `GET /api/events` 增加稳定分页，按 `(created_at DESC, id DESC)` 排序，响应 `{items, nextCursor}`。
- 保持 seed README 中现有事件对象字段不变（`id`、`type`、`payload`、`created_at`），顶层响应只新增 `nextCursor`；错误响应统一为 `{"code":"...","message":"..."}`。
- `limit` 必须是 1–100 的整数，默认 20，非法返回 400 `INVALID_LIMIT`。
- `cursor` 是不透明字符串；下一页从上一页最后一项之后继续，不得重复或漏项；同一 `created_at` 的多条记录必须靠 `id` 稳定排序。
- 没有更多数据时 `nextCursor` 为 `null`；cursor 格式非法或被篡改返回 400 `INVALID_CURSOR`（服务端需校验 cursor 完整性，例如签名，不能只做无校验解码）；合法但位于末尾之后（即使其指向的记录已不存在）的 cursor 返回空列表和 `null`。
- 不改坏原有响应字段（仅新增 `nextCursor`），不得把未校验的 cursor 直接拼进 SQL。