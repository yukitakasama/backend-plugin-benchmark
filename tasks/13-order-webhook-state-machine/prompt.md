# 13 · 订单状态机与并发支付 Webhook

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 订单状态机：`pending → paid → fulfilled`，`pending/paid → cancelled`。如种子仓库缺少，则补齐 `POST /api/orders`、`POST /api/orders/:id/fulfill`、`POST /api/orders/:id/cancel`。非法转移返回 409 `{"code":"INVALID_TRANSITION"}`；已 cancelled 再 cancel 返回 200 且无副作用；已 fulfilled 的 cancel 返回 409。
- `POST /api/webhooks/payment` 请求体含 `eventId`、`eventType`（`payment.succeeded`）、`orderId`、`amountCents`、`currency`、`occurredAt`。请求头 `X-Signature` 为原始请求体字节与共享密钥（环境变量 `WEBHOOK_SECRET`，默认 `dev-secret`）的 HMAC-SHA256 十六进制，`X-Timestamp` 为 Unix 秒。签名错误返回 400 `INVALID_SIGNATURE`；与当前时间相差超过 300 秒返回 400 `STALE_TIMESTAMP`；两种情况都不处理事件，也不得占用 `eventId`（之后合法重试仍应能正常处理）。必须对原始 body 验签。
- `eventId` 全局幂等：重复事件返回 200 且无额外副作用；同一 `eventId` 携带不同负载返回 409 `EVENT_ID_REUSE`。金额或币种与订单不一致返回 409 `AMOUNT_MISMATCH`，不改订单状态但保留审计记录。
- 金额与币种匹配的 `payment.succeeded`：pending → paid；已 paid/fulfilled 视为幂等成功且不重复副作用；cancelled → 409 `INVALID_TRANSITION`。
- 每次真实状态转移在同一数据库事务内完成：更新订单并递增 version、写状态历史（order_id、from_status、to_status、reason、created_at）、写 outbox（event_id、event_type、payload、created_at）。支付事件的 outbox 使用该 webhook 的 `eventId`，内部命令生成唯一 eventId。任意一步失败整体回滚。状态历史/outbox 用唯一约束兜底，不能因并发重复。
- 并发重复/不同 webhook、并发 fulfill/cancel 时不得丢失更新；version 单调；状态机以数据库最终状态判定。
- 审计契约：每个通过验签并进入处理的 webhook 事件在 `webhook_events` 中恰好一行（同一 `eventId` 去重，重复/幂等请求不新增；并发下不同 `eventId` 也要各自记录）。成功或幂等成功记 `outcome='processed'`；金额/币种不一致记非 `processed`（如 `amount_mismatch`）；非法转移记 `invalid_transition`。审计写入与状态转移、幂等判定在同一事务中，转移失败回滚后同一 `eventId` 仍可重试成功。
- 历史与 outbox 字段：每次真实状态转移写入的 `order_status_history.reason` 必须为非空字符串、`created_at` 非空；outbox 的 `event_type` 非空，`payload` 必须是可解析的 JSON 对象字符串并至少包含 `orderId`。
