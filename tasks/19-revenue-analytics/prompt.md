# 19 · 百万级数据聚合分析与性能预算

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite（`node:sqlite`，无外部依赖）。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 固定数据集：`orders` 约 100 万行、`order_items` 约 300 万行、`users` 约 10 万行，多租户。所需字段至少包括 `orders(id, tenant_id, user_id, status, total_cents, refunded_amount_cents, created_at, paid_at)`、`order_items(order_id, ...)`、`users(id, tenant_id, name)`；具体列可按种子仓库调整，但本题所需信息必须可用。数据集由评测提供。
- 写入接口（如种子仓库缺少，按此契约补齐）：`POST /api/orders/:id/pay` 将订单置为 paid 并写 `paid_at`；`POST /api/orders/:id/refund` 接收 `{refundId, amountCents}`，按 `refundId` 幂等，退款总额不得超过订单 `total_cents`，退款后净收入 `= total_cents - refunded_amount_cents`，退款归属该订单 `paid_at` 所在时间桶。订单创建/查询沿用种子仓库接口。
- 查询接口：`GET /api/analytics/revenue?from=<ISO8601>&to=<ISO8601>&groupBy=day|week|month&topUsersLimit=N`。租户由认证上下文确定，不接受/忽略查询参数里的 `tenantId`；未认证或越权按种子仓库认证规则处理。
- 参数与语义：区间 `[from,to)`（UTC）；from/to 必填合法 ISO8601（允许 Z 或偏移并统一转 UTC），to > from，最长跨度 366 天，超出返回 400 `RANGE_TOO_LONG`；`groupBy` 只允许 day/week/month；`topUsersLimit` 默认 10、范围 1–100；非法参数返回 400。
- 统计口径：计入 `paid_at` 落在 `[from,to)` 且当前为已支付（若种子仓库有 fulfilled，则 paid/fulfilled 均计入并在 README 固定）的订单；净收入 `= total_cents - refunded_amount_cents`；订单数按订单计（全额退款仍计 1 单），退款额单列；桶按 UTC 自然日、自然周（周一开始）、自然月对齐。返回与 `[from,to)` 相交的全部桶（升序），无数据桶补 0；桶归属按 `paid_at`（退款调整回原 `paid_at` 桶）。
- 响应：`{summary:{netRevenueCents,orderCount,refundCents}, buckets:[{bucketStart,netRevenueCents,orderCount,refundCents}], topUsers:[{userId,name,netRevenueCents,orderCount}]}`。`topUsers` 为区间内该租户用户按净收入降序，净收入相同按 `user_id` 升序，取前 N；无订单用户不出现；金额单位为分。
- 性能/实现约束：查询不得实时对原始 `orders`/`order_items` 做全表聚合或逐行扫描；必须建立并维护预聚合/物化表（如按 tenant+day 的收入汇总、按 tenant+user+day 的用户汇总，或等价设计）并走索引查询。写入/退款与物化更新同事务，或保证写接口返回后立即可查（读己写强一致）。
- 提供 `npm run analytics:rebuild`：从原始表分批重建物化表，幂等可重跑，不能一次性把全表读入内存；失败/中断后可重跑并最终与原始数据一致。README 记录物化表设计、索引、维护方式和口径。
- 性能预算：评测机固定数据集上，典型查询（如 31 天 day、365 天 day、90 天 week、366 天 month、Top10）p95 ≤ 300ms；并发查询与写入时无跨租户串数据或明显超时。

## 种子仓库公开契约

以下契约固定，细节和完整表结构见 `README.md`：

- 认证 stub：除 `GET /healthz` 外所有路由要求 `X-Tenant-Id`，其值必须是 `tenants` 表中存在的租户；缺失/不存在返回 `401`，错误体 `{error:{code,message}}`。认证后租户只来自该请求头，query/body/路径中的 `tenantId` 被忽略。其他租户的订单在读取、支付、退款时均按 `404 ORDER_NOT_FOUND` 处理。
- `POST /api/orders` 沿用种子接口：JSON `{userId, totalCents}` 创建 `pending` 订单并返回 `Order`；`GET /api/orders/:id` 返回 `Order`。`Order` 字段为 `{id, tenantId, userId, status, totalCents, refundedAmountCents, netRevenueCents, createdAt, paidAt}`。
- `POST /api/orders/:id/pay`：待支付订单置为 `paid` 并写入当前 UTC `paid_at`；`paid`/`fulfilled` 重复调用幂等成功且不改 `paid_at`；`cancelled` 返回 `409 INVALID_TRANSITION`。返回更新后的 `Order`。
- `POST /api/orders/:id/refund`：JSON `{refundId, amountCents}`，`refundId` 非空（trim 后）且长度不超过 128，`amountCents` 为正整数；仅 `paid`/`fulfilled` 可退，否则 `409 ORDER_NOT_PAID`；超额/已全额退款返回 `409 REFUND_EXCEEDS_TOTAL`；非法字段 `400 VALIDATION_ERROR`；非法 JSON `400 INVALID_JSON`；非 JSON content-type `415 UNSUPPORTED_MEDIA_TYPE`。`refundId` 按租户幂等：相同订单和金额重放返回 `200` 且 `replayed:true`；同一 `refundId` 用于不同订单或金额返回 `409 REFUND_ID_REUSED`。成功响应 `{order, refundId, amountCents, replayed}`。
- 分析参数校验顺序与错误码：先 `from`/`to`（缺失、格式非法、`to <= from` → `400 INVALID_RANGE`），再跨度（>366 天 → `400 RANGE_TOO_LONG`），再 `groupBy`（非法 → `400 INVALID_GROUP_BY`），最后 `topUsersLimit`（非 1–100 整数 → `400 INVALID_TOP_USERS_LIMIT`）。`from`/`to` 接受 `YYYY-MM-DDTHH:mm:ss[.fraction](Z|±HH:MM)` 并转 UTC；`bucketStart` 为 UTC 日期字符串 `YYYY-MM-DD`；`fulfilled` 与 `paid` 同样计入。
- 重建脚本：`npm run analytics:rebuild -- [--batch-size=N] [--sleep-ms=M]`。`--batch-size` 默认取 `ANALYTICS_REBUILD_BATCH_SIZE` 或 5000；`--sleep-ms` 用于在批之间休眠以便验证中断恢复。脚本应向 stdout 输出 JSON 行进度（`start`/`progress`/`done`），成功退出码 0。基线脚本未实现。
- Fixture：`scripts/generate-fixtures.ts` 可按 `--orders/--items/--users/--tenants/--days/--start/--seed` 生成确定性的原始数据（默认 100 万/300 万/10 万/8 租户/366 天），要求基础数据表为空；生成后需运行重建再查询。

物化表名称、列、索引和重建策略由你设计；完成后在 README 中记录物化表设计、索引、维护方式、重建流程与口径。