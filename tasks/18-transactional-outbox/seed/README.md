# 任务种子仓库：订单与事务性 Outbox

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` / `npm run dev` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。
- 所有时间戳使用 ISO-8601 UTC 字符串（例如 `2026-01-02T03:04:05.678Z`）。

## 现有路由

订单 JSON 字段为 `{ id, status, version, totalCents, createdAt, updatedAt }`。

- `POST /api/orders`：请求体 `{ totalCents }`（正整数，单位分），创建 `status=pending`、`version=0` 的订单，返回 `201` 和订单 JSON。
- `GET /api/orders/:id`：返回 `200` 和订单 JSON；不存在返回 `404 { code: "NOT_FOUND", message }`。
- `POST /api/orders/:id/pay`：基线实现直接把订单置为 `paid`、`version=1` 并返回 `200` 和订单 JSON（尚未写 outbox，也没有事务包裹）；不存在返回 `404`。
- `GET /healthz`：健康检查。

尚未实现 `POST /api/orders/:id/fulfill`（当前返回 404）；题目要求补一个最小履约接口。
错误响应为 JSON `{ code, message }`；未处理的内部错误返回 5xx（种子实现为 `500 { code: "INTERNAL_ERROR", message: "Internal server error" }`）。

## 数据库

`orders` 表列：

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `status TEXT NOT NULL`（当前取值 `pending` / `paid` / `fulfilled`，基线创建时为 `pending`）
- `version INTEGER NOT NULL`（基线创建时为 0；paid 为 1；fulfilled 为 2）
- `total_cents INTEGER NOT NULL`
- `created_at TEXT NOT NULL`
- `updated_at TEXT NOT NULL`

同目录 `src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。
`openDb` 默认使用 `DB_PATH` 或 `./data/app.sqlite`，并启用 WAL 与 `busy_timeout`。
