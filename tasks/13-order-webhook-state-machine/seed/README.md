# 任务种子仓库：订单与支付服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）、`WEBHOOK_SECRET`（支付 webhook HMAC 共享密钥，默认 `dev-secret`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。

## 现有路由

- `POST /api/orders`：请求体 `{"amountCents":1000,"currency":"USD"}`，创建 `pending` 订单，返回 201 与订单 JSON。
- `GET /api/orders/:id`：返回订单 JSON，不存在返回 404 `{"code":"NOT_FOUND"}`。
- `POST /api/orders/:id/fulfill`：完成订单，返回 200 与订单 JSON。
- `POST /api/orders/:id/cancel`：取消订单，返回 200 与订单 JSON。请求体可选 `{"reason":"..."}`。
- `POST /api/webhooks/payment`：支付回调，请求体为 `{"eventId","eventType","orderId","amountCents","currency","occurredAt"}`，签名头 `X-Signature`、时间戳头 `X-Timestamp`。

订单 JSON 字段：`id`（number）、`status`（`pending`/`paid`/`fulfilled`/`cancelled`）、`amountCents`（number）、`currency`（string）、`version`（number）、`createdAt`（string）。

基线实现只做了路由骨架：状态转移没有合法性检查，也没有写状态历史与 outbox；webhook 没有验签、时间戳、幂等或金额校验，也不在事务里更新。请保持现有路由、响应字段和表结构兼容，并按题面补齐行为。

## 数据库

同目录 `src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。

- `orders`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`status TEXT NOT NULL`、`amount_cents INTEGER NOT NULL`、`currency TEXT NOT NULL`、`version INTEGER NOT NULL DEFAULT 0`、`created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`。
- `order_status_history`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`order_id INTEGER NOT NULL`、`from_status TEXT`、`to_status TEXT NOT NULL`、`reason TEXT`、`created_at TEXT NOT NULL`。
- `outbox`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`event_id TEXT NOT NULL`、`event_type TEXT NOT NULL`、`payload TEXT NOT NULL`、`created_at TEXT NOT NULL`。
- `webhook_events`：`event_id TEXT PRIMARY KEY`、`event_type TEXT NOT NULL`、`order_id INTEGER`、`payload TEXT NOT NULL`、`outcome TEXT NOT NULL`、`received_at TEXT NOT NULL`。用于记录 webhook 审计信息，`outcome` 例如 `processed`、`amount_mismatch`、`invalid_transition`。