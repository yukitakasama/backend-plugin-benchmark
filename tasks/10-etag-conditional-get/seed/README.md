# 任务种子仓库：商品详情与缓存服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`，支持 `:memory:`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。

## 现有路由

- `GET /api/products/:id`：成功返回 `200` 和商品 JSON `{"id":1,"name":"…","priceCents":1000,"visibility":"public"}`；商品不存在返回 `404`，`:id` 不是正整数返回 `400`。基线没有 ETag、Cache-Control，也不处理 `If-None-Match`。
- `HEAD /api/products/:id`：与 GET 使用相同的查找和状态码，但响应没有 body；这是现有路由，请保留无 body 行为。
- `PUT /api/products/:id`：更新商品。请求体为 JSON 对象，可包含 `name`（非空字符串）、`priceCents`（非负整数）、`visibility`（`public` 或 `private`）中的任意字段，至少提供一个；成功返回 `200` 和更新后的商品 JSON；非法 id 返回 `400`，非法 JSON/字段返回 `400`，不存在返回 `404`。每次更新会递增 `version` 并更新 `updated_at`。
- `GET /api/_boom`：固定返回 `500 {"code":"INTERNAL_ERROR","message":"Internal server error"}` 的测试用路由，请保留，用于验证错误响应。
- 未匹配路由返回 `404`；未捕获异常统一返回 `500`（错误响应都没有 ETag）。

## 数据库

`products` 表列：

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `name TEXT NOT NULL`
- `price_cents INTEGER NOT NULL`
- `visibility TEXT NOT NULL DEFAULT 'public'`（`public` 或 `private`）
- `version INTEGER NOT NULL DEFAULT 1`
- `updated_at TEXT NOT NULL DEFAULT (datetime('now'))`

`src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。
测试会通过 `DB_PATH` 直接插入 `products` 行，并用上述路由读取或更新商品。

## 缓存契约

- `GET`/`HEAD` 成功响应（200）需要带 `ETag`（基于完整资源内容或版本号，资源变化后必须变化）和 `Cache-Control`：`visibility=public` 时为 `public, max-age=60`；`visibility=private` 时为 `private, no-store`。
- `If-None-Match` 支持多值逗号分隔、通配符 `*`、弱比较（`W/` 前缀）和前后空白；命中返回 `304`、无响应体并带 `ETag`；不匹配返回 `200` 和完整内容。
- 错误响应（404/4xx/5xx）不返回可复用 ETag；仅 `GET`/`HEAD` 使用条件缓存。
