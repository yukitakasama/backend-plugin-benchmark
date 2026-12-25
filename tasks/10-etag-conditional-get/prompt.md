# 10 · ETag 与条件 GET 缓存

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 为 `GET /api/products/:id` 实现条件缓存：成功响应带 ETag（基于完整资源内容或版本号，资源变化后必须变化）和 Cache-Control（公开商品 `public, max-age=60`；私有或需登录商品 `private, no-store`）。
- 正确处理 `If-None-Match`：多值逗号分隔、通配符 `*`、弱比较（`W/` 前缀）、前后空白。命中返回 304、无响应体、带 ETag；不匹配返回 200 和完整内容。
- 404/4xx/5xx 不返回可复用 ETag；仅 GET/HEAD 使用条件缓存；写操作更新资源后，后续 GET 的 ETag 必须立即变化；并发读写不得返回与内容不一致的 ETag。
- 不改变原商品 JSON 字段；若已有 HEAD 路由，保持无响应体。
