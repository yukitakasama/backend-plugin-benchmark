# 任务种子仓库：商品搜索服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`，支持 `:memory:`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。

## 现有路由

- `GET /api/search`：基线实现直接拼接查询参数，且没有参数校验；请按题目要求实现安全、完整的搜索。
- `GET /healthz`：健康检查。
- 未匹配路由返回 `404 {"code":"NOT_FOUND","message":"Not found"}`；未捕获异常统一返回 `500 {"code":"INTERNAL_ERROR","message":"Internal server error"}`。

## 数据库

`products` 表列：

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `name TEXT NOT NULL`：商品名
- `category TEXT NOT NULL`：分类
- `price_cents INTEGER NOT NULL`：价格（分，非负整数）
- `created_at TEXT NOT NULL DEFAULT (datetime('now'))`

`src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。
测试会通过 `DB_PATH` 指向的数据库直接读写 `products` 表，并可能用 `node src/server.ts` 启动服务。

## 搜索契约

- 响应：`{ "items": [{ "id": 1, "name": "…", "category": "…", "priceCents": 1000 }], "total": 1, "page": 1, "pageSize": 20 }`；商品字段沿用上表列（`price_cents` 以 `priceCents` 返回）。
- `q`：可选，最长 100 字符；缺失或空字符串表示不过滤；对 `name` 做不区分大小写的子串匹配（SQLite `LIKE` 默认对 ASCII 不区分大小写）。`%`、`_`、反斜杠按字面量匹配。
- `category`：可选，缺失或空字符串表示不过滤；精确匹配。
- `minPrice` / `maxPrice`：可选，非负整数（单位分）；缺失或空字符串表示不过滤；`minPrice > maxPrice` 返回 400。
- `page`：可选，默认 1，必须为 ≥1 的整数；`pageSize`：可选，默认 20，必须为 1–100 的整数；缺失或空字符串用默认值。
- `sort`：可选，仅允许 `price_asc`、`price_desc`、`name_asc`、`name_desc`，默认 `name_asc`（缺失或空字符串用默认值）；相同排序值以 `id ASC` 为次级排序；`name_*` 使用 SQLite 默认 `BINARY` 排序（`ORDER BY name`）。
- 任何非法参数（非法分页、非法价格、`minPrice > maxPrice`、非法 `sort`、`q` 超过 100 字符等）返回 `400` JSON 错误，不能返回 500。
