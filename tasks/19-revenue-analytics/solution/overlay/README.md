# 19 · 百万级数据聚合分析与性能预算（参考实现）

Node.js 24 + TypeScript（原生类型剥离，无编译步骤）+ `node:sqlite`，无外部 npm 依赖。在种子仓库基础上实现了支付、退款、收入分析查询、物化表和分批重建脚本。

## 运行

```bash
npm start                 # node src/server.ts
npm run dev
npm run typecheck
npm run fixtures:generate # 生成原始 fixture 数据
npm run analytics:rebuild -- --batch-size=10000
```

环境变量：`HOST`（默认 `127.0.0.1`）、`PORT`（默认 `3000`）、`DB_PATH`（默认 `data/app.db`）、`ANALYTICS_REBUILD_BATCH_SIZE`（默认 `5000`）。服务启动执行 `migrate()`，自动创建基础表、物化表、幂等表和索引。

## 公开契约

- 认证 stub：除 `GET /healthz` 外都要求 `X-Tenant-Id`，且必须是 `tenants` 表中存在的 id；缺失/未知返回 `401 UNAUTHENTICATED`。租户只来自该请求头，query/body/路径中的 `tenantId` 被忽略；其他租户订单统一 `404 ORDER_NOT_FOUND`。
- 错误体：`{error:{code,message}}`。
- `POST /api/orders`：JSON `{userId, totalCents}` 创建 `pending` 订单，`201 Order`；用户不存在 `404 USER_NOT_FOUND`；参数非法 `400 VALIDATION_ERROR`。
- `GET /api/orders/:id`：`200 Order` 或 `404 ORDER_NOT_FOUND`。
- `POST /api/orders/:id/pay`：`pending` → `paid` 并写当前 UTC `paid_at`；`paid`/`fulfilled` 幂等返回相同 `paid_at`；`cancelled` → `409 INVALID_TRANSITION`；返回 `200 Order`。
- `POST /api/orders/:id/refund`：JSON `{refundId, amountCents}`，`refundId` trim 后非空且长度 ≤ 128，`amountCents` 为正整数。按租户内 `refundId` 幂等；相同订单+金额重放返回 `200` 且 `replayed:true`；同 `refundId` 不同订单/金额 `409 REFUND_ID_REUSED`；订单非 `paid`/`fulfilled` `409 ORDER_NOT_PAID`；累计超额 `409 REFUND_EXCEEDS_TOTAL`。成功返回 `200 {order,refundId,amountCents,replayed}`。非法字段 `400 VALIDATION_ERROR`、非法 JSON `400 INVALID_JSON`、非 JSON content-type `415 UNSUPPORTED_MEDIA_TYPE`。
- 收入查询：`GET /api/analytics/revenue?from&to&groupBy&topUsersLimit`。校验顺序：`from`/`to`（`INVALID_RANGE`）→ 跨度 ≤ 366 天（`RANGE_TOO_LONG`）→ `groupBy`（`INVALID_GROUP_BY`）→ `topUsersLimit` 1–100 默认 10（`INVALID_TOP_USERS_LIMIT`）。`from`/`to` 接受 `YYYY-MM-DDTHH:mm:ss[.fraction](Z|±HH:MM)` 并归一到 UTC。区间 `[from,to)`；桶按 UTC 日/周一自然周/自然月对齐，返回与区间相交的全部桶（升序、`bucketStart` 为 `YYYY-MM-DD`、无数据补 0）。
- 统计：仅当前 `paid`/`fulfilled` 且 `paid_at` 在区间内的订单；`netRevenueCents = total_cents - refunded_amount_cents`；`orderCount` 按订单数（全额退款仍计 1）；`refundCents` 单列；桶归属按 `paid_at`，退款调整回原桶。`topUsers` 按净收入降序、净收入并列按 `userId` 字典序升序取前 N，无订单用户不出现；名称取 `users.name`。响应 `{summary,buckets,topUsers}`，金额为分。
- `Order` 字段：`{id, tenantId, userId, status, totalCents, refundedAmountCents, netRevenueCents, createdAt, paidAt}`。

基础表（种子 schema，保持兼容）：`tenants`、`users(tenant_id,id,name)`、`orders(tenant_id,id,...)`、`order_items`。基础索引 `idx_orders_tenant_created`、`idx_orders_tenant_paid`、`idx_orders_tenant_user`、`idx_order_items_order`。

## 物化表设计

### 表与索引（`src/db.ts` 迁移）

| 表 | 主键/索引 | 用途 |
| --- | --- | --- |
| `analytics_daily(tenant_id, day, net_revenue_cents, order_count, refund_cents)` | `PRIMARY KEY(tenant_id, day)`，`WITHOUT ROWID` | 按租户+UTC 日的收入、订单数、退款额汇总 |
| `analytics_user_daily(tenant_id, day, user_id, net_revenue_cents, order_count)` | `PRIMARY KEY(tenant_id, day, user_id)`，`WITHOUT ROWID` | 按租户+日+用户的汇总 |
| `analytics_user_month(tenant_id, month, user_id, net_revenue_cents, order_count)` | `PRIMARY KEY(tenant_id, month, user_id)`，`WITHOUT ROWID` | 按租户+UTC 月+用户的汇总，加速长时间范围的 TopUsers |
| `analytics_order_facts(tenant_id, order_id, user_id, paid_at_ms, paid_day, net_revenue_cents, refund_cents)` | `PRIMARY KEY(tenant_id, order_id)` + 覆盖索引 `idx_facts_tenant_paid(tenant_id, paid_at_ms, paid_day, user_id, net_revenue_cents, refund_cents)` | 每个已支付/履约订单一行；只查询区间两端不足整天的边界片段 |
| `refunds(tenant_id, refund_id, order_id, amount_cents, created_at)` | `PRIMARY KEY(tenant_id, refund_id)` + `idx_refunds_tenant_order(tenant_id, order_id)` | 退款幂等与防重 |

`analytics_user_month` 与 `analytics_order_facts` 不是原始表的副本：前者是预聚合月汇总，后者只用于精确处理任意 `from`/`to` 时刻（不落在 UTC 零点）的边界，避免把整天汇总当成部分日数据。

### 查询路径

1. 由 `from`/`to` 生成相交桶列表并初始化为 0。
2. `splitByUtcDay` 将区间拆成“完整 UTC 日区间 + 最多两段不足整天的边界区间”。完整日部分只读 `analytics_daily`（主键范围查找）；边界部分按 `paid_at_ms` 范围读 `analytics_order_facts`（覆盖索引）并按 `paid_day` 归入桶。按 `day`/`week`/`month` 将日汇总映射到桶起点。
3. `summary` 等于所有桶之和；查询只用 `analytics_daily` 与 `analytics_order_facts`，不读取 `orders`/`order_items`。
4. TopUsers 使用 `splitByUtcMonth`：区间内的完整 UTC 月读 `analytics_user_month`；完整月之外的完整日读 `analytics_user_daily`；不足整天的边界读 `analytics_order_facts`。三类来源用 `UNION ALL` 后 `GROUP BY user_id`，在 SQLite 内按净收入降序、`user_id` 升序 `LIMIT N`，再按主键查 `users.name`，只返回前 N。
5. 所有读路径均带 `tenant_id` 前缀约束，走主键或覆盖索引；查询 SQL 中不含 `orders`/`order_items`。

### 写入与一致性

支付、退款和物化更新在同一个同步 SQLite 事务（`BEGIN IMMEDIATE`）中完成；事务失败会回滚订单和物化表。WAL + `busy_timeout=30000`，成功返回后下一次查询立即可见（读己写）。

- `pay`：读取订单；`paid`/`fulfilled` 幂等直接返回；`pending` 时更新 `status/paid_at`，按 `total_cents - refunded_amount_cents` 增加 `analytics_daily`、`analytics_user_daily`、`analytics_user_month`，并插入 `analytics_order_facts`。同一订单重复支付不会重复累加。
- `refund`：先查 `refunds` 已存在的 `(tenant_id, refund_id)`；完全相同的订单/金额重放直接返回 `replayed:true`，不同则冲突。然后在同一事务中校验 `paid`/`fulfilled` 与剩余可退额，写 `refunds`、更新 `orders.refunded_amount_cents`，从 `analytics_daily` 与 `analytics_order_facts` 扣减净收入并增加退款额，从 `analytics_user_daily`/`analytics_user_month` 扣减净收入；订单数不变。所有物化更新都检查影响行数，缺失则回滚并返回 500，避免只写一半。
- 退款归属原 `paid_at`：用订单 `paid_at` 解析出 UTC 日/月，调整对应汇总和 fact 行。
- 直接向原始表导入的 fixture 不会自动生成物化数据，需要先运行重建。

### 重建策略（`scripts/rebuild-analytics.ts`）

`npm run analytics:rebuild -- [--batch-size=N] [--sleep-ms=M]`：

1. 单个 `BEGIN IMMEDIATE` 事务内，先清空 `analytics_daily`、`analytics_user_daily`、`analytics_user_month`、`analytics_order_facts`；保留 `refunds` 幂等记录。
2. 用 `SELECT id FROM orders WHERE id > ? ORDER BY id LIMIT ?` 按主键批量取边界，逐批用 `INSERT ... SELECT ... GROUP BY ... ON CONFLICT DO UPDATE` 从 `orders` 聚合写入日/用户日/用户月汇总，并插入 fact 行。每批只处理固定数量订单，内存不随全表增长。
3. 每批 stdout 输出一行 JSON 进度（`start`/`progress`/`done`）；`--sleep-ms` 可在批间延迟，便于验证中断。
4. 全部批次提交后退出 0。任意失败或进程被 SIGKILL 时事务回滚，旧的已提交物化数据保持可用；再次运行会从空物化表重算，天然幂等，最终与原始表一致。重建期间 WAL 读者看到旧快照，写事务会等待提交。

## 认证、表结构与脚本

认证、基础表、fixture 参数和默认值、`src/db.ts`/`src/auth.ts`/`src/orders.ts` 导出与种子仓库一致；订单和退款字段见上文。Fixture 默认官方规模：100 万订单、300 万明细、10 万用户、8 租户、366 天；可用 `--orders/--items/--users/--tenants/--days/--start/--seed` 缩小。要求基础数据表为空，生成后先重建。

## 参考实现文件

- `src/db.ts`：新增物化表、`refunds` 与索引。
- `src/time.ts`：ISO-8601 解析、UTC 日/周/月对齐与区间拆分。
- `src/analytics.ts`：桶/汇总/TopUsers 查询，只访问物化表。
- `src/orders.ts`：支付、退款事务与幂等。
- `src/server.ts`：路由、认证、校验与错误响应。
- `scripts/rebuild-analytics.ts`：分批重建。
