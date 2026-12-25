# 参考解：订单状态机与并发支付 Webhook

- `overlay/src/db.ts`：在原有表上补充唯一索引——`order_status_history(order_id, from_status, to_status)` 与 `outbox(event_id)`，作为并发重复的数据库兜底。
- `overlay/src/server.ts`：
  - 状态转移（fulfill/cancel）在 `BEGIN IMMEDIATE` 事务内按数据库当前状态判定，`UPDATE ... WHERE id=? AND status=?` 递增 version，并在同一事务写状态历史与 outbox（内部命令用 `randomUUID()` 生成 eventId）。cancelled 重复 cancel 直接返回当前订单，无写入。
  - 支付 webhook 直接对原始请求体字节做 HMAC-SHA256 验签，再校验 X-Timestamp 与当前时间相差不超过 300 秒，之后才解析 JSON。
  - `webhook_events.event_id` 作为幂等键，保存规范化 JSON 以便同一 eventId 不同负载返回 `EVENT_ID_REUSE`；金额/币种不符和 cancelled 订单分别记录 `amount_mismatch` / `invalid_transition` 审计并返回 409。
  - 真实 pending→paid 转移在同一事务内更新订单、写历史、写以 webhook eventId 为 event_id 的 outbox、写 `webhook_events`；任何错误整体回滚。paid/fulfilled 收到支付事件为幂等成功，不写历史/outbox。