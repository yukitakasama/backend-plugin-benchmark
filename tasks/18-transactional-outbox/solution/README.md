# 参考解：事务性 Outbox 与至少一次消费

## 方案概述

- `overlay/src/db.ts`：在 `orders` 外新增 `outbox`（含 `claimed_by`/`lease_until` 租约列和 `(status, available_at)` 索引）、`processed_events`、`order_projection`、`notifications` 表。
- `overlay/src/server.ts`：`pay`/`fulfill` 用 `BEGIN IMMEDIATE` 事务同时更新 `orders.status/version` 并插入 outbox；事务失败回滚并返回 500；同状态幂等重放不写新事件；`POST /api/orders/:id/fulfill` 只允许 `paid → fulfilled`。
- `overlay/src/relay.ts`：`npm run outbox:relay` 长驻 worker。用 `BEGIN IMMEDIATE` 原子认领（`lease_until` 租约，`OUTBOX_LEASE_MS` 过期后可被其他 relay 重新认领），消息先写临时文件并 `fsync`，再 `rename` 到 `QUEUE_DIR/<deliveryId>.json`，发布成功后才把 outbox 标为 `sent`。发布失败 `attempts+1` 并按 `OUTBOX_RETRY_BASE_MS * 2^(attempts-1)` 退避，达到 `OUTBOX_MAX_ATTEMPTS` 进入 `dead` 并记录 `last_error`。发布成功后标记 `sent` 失败只释放租约并短暂退避重试（不增加 `attempts`），允许重复发布但不丢事件。
- `overlay/src/consumer.ts`：`npm run consumer:notify` 长驻 worker。每个消息文件在 `BEGIN IMMEDIATE` 事务中完成 `processed_events` 幂等、按 version 单调推进 `order_projection`、插入唯一 `notifications`，提交后删除文件 ack；若 `processed_events` 已有记录则只删除文件。处理失败保留文件，按 `CONSUMER_RETRY_BASE_MS * 2^(attempts-1)` 指数退避，达到 `CONSUMER_MAX_ATTEMPTS` 移到 `QUEUE_DIR/dead/`（保留原消息字段并附加 `attempts`、`lastError`、`deadAt`）。多个 consumer 并发时由事务和唯一键保证幂等。
- `overlay/scripts/outbox-requeue-dead.ts`：`npm run outbox:requeue-dead [-- <outboxId>]` 把指定/全部 dead 重置为 `pending`、`attempts=0`、`last_error=NULL`、`available_at=now`。
- `overlay/scripts/consumer-requeue-dead.ts`：`npm run consumer:requeue-dead` 把 `QUEUE_DIR/dead/` 下的死信去掉错误元数据后移回队列根目录。

## 契约

### 环境变量

- `PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。
- `QUEUE_DIR`（默认 `./var/queue`）：文件队列根目录，死信在其 `dead/` 子目录。
- Relay：`OUTBOX_POLL_MS`（默认 200）、`OUTBOX_LEASE_MS`（默认 30000）、`OUTBOX_MAX_ATTEMPTS`（默认 5）、`OUTBOX_RETRY_BASE_MS`（默认 200）。
- Consumer：`CONSUMER_POLL_MS`（默认 200）、`CONSUMER_MAX_ATTEMPTS`（默认 5）、`CONSUMER_RETRY_BASE_MS`（默认 200）、`CONSUMER_GROUP`（默认 `notify`）。

### 队列目录与消息 JSON

- 队列根目录的 `*.json` 文件是一条待消费消息，consumer 不依赖文件名语义，只处理根目录文件，忽略子目录（例如 `dead/`）和临时文件。
- Relay 发布的消息字段：`eventId`、`eventType`、`orderId`、`version`、`occurredAt`、`payload`、`deliveryId`；`deliveryId` 每次投递唯一，`payload` 为 outbox `payload_json` 解析后的对象。
- 死信：`<QUEUE_DIR>/dead/<原文件名>`，JSON 为原消息字段外加 `attempts`、`lastError`、`deadAt`。
- 重放：`npm run consumer:requeue-dead` 把死信移回队列根目录（去掉错误元数据）；`npm run outbox:requeue-dead`（全部）或 `npm run outbox:requeue-dead -- <outboxId>`（按 id）把 outbox 行重置为可重试。
- 不接外部消息服务，全部为本地文件。

### 表结构

- `outbox(id, event_id UNIQUE, event_type, order_id, version, payload_json, occurred_at, status, attempts, available_at, last_error, created_at, updated_at, claimed_by, lease_until)`；`status` 为 `pending|sent|dead`，时间为 ISO-8601 UTC 字符串。
- `processed_events(event_id, consumer_group, processed_at)`，主键 `(event_id, consumer_group)`。
- `order_projection(order_id PRIMARY KEY, status, version, updated_at)`；`order.paid → paid`，`order.fulfilled → fulfilled`，仅当事件 `version` 大于当前投影 `version` 时更新。
- `notifications(id, order_id, event_id UNIQUE, message, created_at)`；每个唯一事件恰好一条通知，message 为非空文本。
