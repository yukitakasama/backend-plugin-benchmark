# 任务种子仓库：订单与事务性 Outbox

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` / `npm run dev` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- `npm run outbox:relay`：长驻 relay worker，将 outbox 发布到文件队列。
- `npm run consumer:notify`：长驻 consumer worker，消费队列消息并写通知。
- `npm run outbox:requeue-dead [-- <outboxId>]`：把全部（或指定 id）`dead` outbox 重置为可重试。
- `npm run consumer:requeue-dead`：把队列 `dead/` 下的死信移回可消费队列。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）、`QUEUE_DIR`（默认 `./var/queue`）。
- Relay：`OUTBOX_POLL_MS`（默认 200）、`OUTBOX_LEASE_MS`（默认 30000）、`OUTBOX_MAX_ATTEMPTS`（默认 5）、`OUTBOX_RETRY_BASE_MS`（默认 200）。
- Consumer：`CONSUMER_POLL_MS`（默认 200）、`CONSUMER_MAX_ATTEMPTS`（默认 5）、`CONSUMER_RETRY_BASE_MS`（默认 200）、`CONSUMER_GROUP`（默认 `notify`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。
- 所有时间戳使用 ISO-8601 UTC 字符串（例如 `2026-01-02T03:04:05.678Z`）。

## 路由

订单 JSON 字段为 `{ id, status, version, totalCents, createdAt, updatedAt }`。

- `POST /api/orders`：请求体 `{ totalCents }`（正整数，单位分），创建 `status=pending`、`version=0` 的订单，返回 `201` 和订单 JSON。
- `GET /api/orders/:id`：返回 `200` 和订单 JSON；不存在返回 `404 { code: "NOT_FOUND", message }`。
- `POST /api/orders/:id/pay`：在单个 DB 事务中把 `pending` 订单置为 `paid`、`version=1` 并插入 `order.paid`（version=1）outbox；失败回滚并返回 5xx；已 `paid`/`fulfilled` 的幂等重放返回 `200` 当前订单且不新增 outbox。
- `POST /api/orders/:id/fulfill`：在单个 DB 事务中把 `paid` 订单置为 `fulfilled`、`version=2` 并插入 `order.fulfilled`（version=2）outbox；`pending` 返回 `409 { code: "INVALID_STATE", message }`；已 `fulfilled` 幂等重放返回 `200` 当前订单且不新增 outbox。
- `GET /healthz`：健康检查。
- 错误响应为 JSON `{ code, message }`；内部错误返回 `500 { code: "INTERNAL_ERROR", message: "Internal server error" }`。

## 数据库

### `orders`

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `status TEXT NOT NULL`：`pending` / `paid` / `fulfilled`
- `version INTEGER NOT NULL`：`pending=0`、`paid=1`、`fulfilled=2`
- `total_cents INTEGER NOT NULL`
- `created_at TEXT NOT NULL`
- `updated_at TEXT NOT NULL`

### `outbox`

- `id`：自增主键。
- `event_id`：事件唯一 ID（唯一约束），每次真实状态转移生成新的 ID。
- `event_type`：`order.paid` 或 `order.fulfilled`。
- `order_id`：所属订单 ID。
- `version`：事件版本（paid=1，fulfilled=2）。
- `payload_json`：事件载荷 JSON 文本，至少含 `orderId`（当前实现含 `orderId`、`status`、`version`）。
- `occurred_at`：事件发生时间。
- `status`：`pending`（待发布）/ `sent`（已成功发布）/ `dead`（重试耗尽）。
- `attempts`：发布失败次数；达到 `OUTBOX_MAX_ATTEMPTS` 后进入 `dead`。
- `available_at`：最早可再次认领/发布的时间。
- `last_error`：最近一次失败或标记 sent 失败的错误信息。
- `created_at` / `updated_at`：创建与更新时间。
- `claimed_by` / `lease_until`：relay 认领者与租约到期时间；租约过期后可被其他 relay 重新认领。

### `processed_events`、`order_projection`、`notifications`

- `processed_events(event_id, consumer_group, processed_at)`：主键 `(event_id, consumer_group)`，幂等记录。
- `order_projection(order_id PRIMARY KEY, status, version, updated_at)`：按事件 version 单调推进，旧版本不回退。
- `notifications(id, order_id, event_id UNIQUE, message, created_at)`：每个唯一事件恰好一条通知。

同目录 `src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。
`openDb` 默认使用 `DB_PATH` 或 `./data/app.sqlite`，并启用 WAL 与 `busy_timeout`。

## 文件队列、死信与重放

- 队列根目录为 `QUEUE_DIR`（默认 `./var/queue`），死信目录为 `<QUEUE_DIR>/dead/`。
- Relay 用租约认领 outbox 后，把消息先写入临时文件并 `fsync`，再原子 `rename` 为 `<deliveryId>.json`；发布成功后才把 outbox 标记 `sent`。
- 消息 JSON 字段：`eventId`、`eventType`、`orderId`、`version`、`occurredAt`、`payload`（outbox `payload_json` 解析后的对象）、`deliveryId`（每次投递唯一）。
- Consumer 处理根目录任意 `*.json`（忽略 `.` 开头的临时文件和 `dead/` 子目录）；在同一事务中写 `processed_events`、按 version 更新 `order_projection`、插入唯一 `notifications`，提交后删除消息文件作为 ack。
- 处理失败不 ack，按 `CONSUMER_RETRY_BASE_MS * 2^(attempts-1)` 退避重试，不热循环；达到 `CONSUMER_MAX_ATTEMPTS` 后移入 `<QUEUE_DIR>/dead/<原文件名>`，内容为原消息字段外加 `attempts`、`lastError`、`deadAt`。
- 重放：`npm run consumer:requeue-dead` 把死信去掉错误元数据后移回队列根目录；`npm run outbox:requeue-dead` 把全部（或 `-- <outboxId>` 指定）dead outbox 重置为 `pending`、`attempts=0`、`last_error=NULL`、`available_at=now`。
- 全部为本地目录文件队列，不接外部消息服务。
