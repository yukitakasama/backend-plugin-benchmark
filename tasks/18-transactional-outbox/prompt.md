# 18 · 事务性 Outbox 与至少一次消费

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 目标：让订单支付/履约事件可靠发布并触发通知，用本地目录文件队列模拟消息代理（不接外网、不新增服务）。
- 新增 `outbox` 表，至少含 `id`、`event_id`（唯一）、`event_type`、`order_id`、`version`、`payload_json`、`occurred_at`、`status`（`pending|sent|dead`）、`attempts`、`available_at`、`last_error`、`created_at`、`updated_at`；字段语义写入 README。支付使订单进入 paid 时写 `order.paid`（version=1），履约使订单进入 fulfilled 时写 `order.fulfilled`（version=2）；每次真实状态转移事件 ID 唯一。如种子仓库缺少履约接口，补一个最小 `POST /api/orders/:id/fulfill`。
- 事务性：pay/fulfill 的状态更新、version 递增（如需）与 outbox 插入在同一 DB 事务；outbox 插入失败时订单更新回滚。已支付/已履约的幂等重放不得产生第二条 outbox。
- Relay：`npm run outbox:relay` 长驻 worker。轮询 `pending` 且 `available_at <= now` 的 outbox，用租约/认领锁避免多 relay 正常路径重复认领；把消息以 JSON 文件发布到 `var/queue/`（先写临时文件并落盘，再原子 rename），消息至少含 `eventId`、`eventType`、`orderId`、`version`、`occurredAt`、`payload`、`deliveryId`。只有文件发布成功后才把 outbox 标记 sent；发布成功后、标记 sent 前崩溃或标记失败必须可重试，允许重复发布，但不能丢事件。发布失败按退避重试，超过阈值进入 dead 并保留 `last_error`。提供 `npm run outbox:requeue-dead`（可按 id 或全部）重置为可重试。
- Consumer：`npm run consumer:notify` 长驻 worker。读取 `var/queue/` 消息，对 `order.paid`/`order.fulfilled` 在同一个数据库事务中完成：
- 写入 `processed_events(event_id, consumer_group)` 唯一幂等记录；
- 按事件 version 更新 `order_projection(order_id,status,version)`：仅当新 version > 当前 version 才推进，乱序旧事件不得回退投影状态；
- 插入 `notifications(order_id,event_id,message,created_at)`，`event_id` 唯一；每个唯一事件恰好一条通知（重复投递不重复；乱序的旧版本事件也只为自己的 eventId 生成一次通知，但不推进投影）。
- 事务成功后删除消息文件作为 ack；若事务提交后、删除文件前崩溃，重投时 `processed_events` 已存在，只 ack、不重复副作用。
- Consumer 失败重试：处理事务失败时消息不 ack，按指数退避重试（`CONSUMER_MAX_ATTEMPTS`、`CONSUMER_RETRY_BASE_MS`、轮询间隔可配）；达到上限移入 `var/queue/dead/` 并保留错误信息；`npm run consumer:requeue-dead` 可重新入队；不得热循环。多 consumer 并发安全。
- README 记录队列目录、消息 JSON、死信和重放用法；不接外部消息服务。

## 接口与配置契约（验收依赖，必须一致）

### HTTP 契约（保持种子现有订单字段与路由）

- `POST /api/orders/:id/pay`：`pending` 订单置为 `paid`、`version=1` 并写一条 `order.paid` 事件；订单已是 `paid` 或 `fulfilled` 时返回 `200` 且当前订单 JSON，不新增事件。
- 新增 `POST /api/orders/:id/fulfill`：仅 `paid` 订单可置为 `fulfilled`、`version=2` 并写一条 `order.fulfilled` 事件；`pending` 订单返回 `409 { code: "INVALID_STATE", message }`；已是 `fulfilled` 时返回 `200` 且当前订单 JSON，不新增事件；订单不存在返回 `404`。
- 事务内部失败（如 outbox 插入失败）时订单状态与 version 必须回滚，并返回 5xx JSON 错误响应（例如 `500 { code: "INTERNAL_ERROR", message }`）。
- 成功响应为 `200` 加订单 JSON（字段同种子 README）；每次真实状态转移生成新的唯一 `event_id`。

### 环境变量（所有进程都遵循 `DB_PATH`，worker/CLI 遵循 `QUEUE_DIR`）

- `QUEUE_DIR`（默认 `./var/queue`，即相对当前工作目录的 `var/queue`）：文件队列根目录；死信目录为 `<QUEUE_DIR>/dead/`。
- Relay：`OUTBOX_POLL_MS`（默认 200）、`OUTBOX_LEASE_MS`（默认 30000，认领租约时长）、`OUTBOX_MAX_ATTEMPTS`（默认 5）、`OUTBOX_RETRY_BASE_MS`（默认 200）。
- Consumer：`CONSUMER_POLL_MS`（默认 200）、`CONSUMER_MAX_ATTEMPTS`（默认 5）、`CONSUMER_RETRY_BASE_MS`（默认 200）、`CONSUMER_GROUP`（默认 `notify`）。

### 队列消息与死信格式

- Relay 把每条消息发布为 `<QUEUE_DIR>/<任意文件名>.json`：先在同目录写临时文件并落盘（fsync），再原子 rename 成最终 `.json` 文件；发布完成后目录根中不得残留临时文件。
- 消息 JSON 至少含 `eventId`、`eventType`、`orderId`、`version`、`occurredAt`、`payload`、`deliveryId`；`payload` 是 `payload_json` 解析后的对象，`deliveryId` 每次投递唯一。
- Consumer 消费 `<QUEUE_DIR>` 根目录下任意 `*.json` 文件（不依赖文件名），忽略以 `.` 开头的临时文件与 `dead/` 等子目录。验收可能直接把消息文件写入队列根目录模拟重投。
- 事务成功后删除该消息文件作为 ack；`processed_events` 已有对应记录时只删文件、不产生副作用。
- Consumer 失败时保留原消息文件，第 k 次失败后的重试等待为 `CONSUMER_RETRY_BASE_MS * 2^(k-1)`；失败次数达到 `CONSUMER_MAX_ATTEMPTS` 后将文件移入 `<QUEUE_DIR>/dead/<原文件名>`，内容为原消息字段外加 `attempts`（数字，等于上限）、`lastError`（非空字符串）、`deadAt`（ISO-8601 UTC 字符串）。不得在失败时热循环重试。
- `npm run consumer:requeue-dead`：把 `dead/` 下全部死信去掉上述错误元数据后移回队列根目录（可用 `QUEUE_DIR` 指向队列目录），供 consumer 重新处理。

### Outbox 字段与 Relay 语义

- `outbox` 行创建时 `status='pending'`、`attempts=0`、`available_at`/`occurred_at`/`created_at`/`updated_at` 为 ISO-8601 UTC 字符串；`payload_json` 为合法 JSON 文本，且解析后的对象至少包含 `orderId`（可与事件 `status`/`version` 一并记录）。
- Relay 认领时用数据库事务与租约列保证多 relay 正常路径不重复认领同一行；租约超过 `OUTBOX_LEASE_MS` 未续期/未完成时可被其他 relay 重新认领（用于崩溃恢复）。
- 发布失败：`attempts` 加一，`last_error` 记录错误，按 `OUTBOX_RETRY_BASE_MS * 2^(attempts-1)` 退避重试；`attempts` 达到 `OUTBOX_MAX_ATTEMPTS` 后置 `status='dead'` 并保留 `last_error`。
- 发布成功但标记 `sent` 失败：释放认领并按 `OUTBOX_RETRY_BASE_MS` 退避重试（不因此递增 `attempts` 或进入 dead）；允许重复发布同一事件（新 `deliveryId`），但不得丢事件。
- `npm run outbox:requeue-dead`（无参数）把全部 `dead` 行重置为 `pending`、`attempts=0`、`last_error=NULL`、`available_at=now`；`npm run outbox:requeue-dead -- <outboxId>` 仅重置指定 id 的 dead 行。

### Consumer 表结构（字段名固定）

- `processed_events(event_id, consumer_group, ...)`：`(event_id, consumer_group)` 唯一。
- `order_projection(order_id, status, version, ...)`：`order_id` 唯一；`order.paid → status='paid'`、`order.fulfilled → status='fulfilled'`，仅当消息 `version` 大于当前投影 `version` 时才更新；旧版本事件不推进投影。
- `notifications(order_id, event_id, message, created_at, ...)`：`event_id` 唯一，`message` 为非空字符串，`created_at` 为 ISO-8601 UTC 字符串；每个唯一事件恰好一条通知（包括乱序到达的旧版本事件），不因重复投递或崩溃重投重复。
- Relay/Consumer worker 与两个 requeue CLI 都应支持进程独立启动，可使用与 HTTP 服务相同的 `DB_PATH` 和 `QUEUE_DIR`。
