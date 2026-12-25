# 19 · 百万级数据聚合分析与性能预算

种子仓库是一个可直接运行的 Node.js 24 + TypeScript（Node 原生类型剥离，无编译步骤）服务，使用内置 `node:sqlite`，没有外部 npm 依赖。当前提供基础表结构、租户认证 stub、订单创建/查询接口，以及尚未实现的支付、退款、收入分析接口和重建脚本。

## 运行

```bash
npm start                 # node src/server.ts
npm run dev               # 同 start
npm run typecheck         # tsc --noEmit（只做类型检查，不生成产物）
npm run fixtures:generate # 生成 SQLite fixture（见下文）
npm run analytics:rebuild # 基线脚本显式退出 1；需由做题者实现
```

环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP 监听地址 |
| `PORT` | `3000` | HTTP 监听端口 |
| `DB_PATH` | `data/app.db` | SQLite 数据库文件路径；不存在时自动创建目录和表结构 |
| `ANALYTICS_REBUILD_BATCH_SIZE` | `5000` | 重建脚本默认批大小；可被 `--batch-size` 覆盖 |

服务启动时会执行 `src/db.ts` 的 `migrate()`。所有时间戳以 UTC 写入/计算，金额单位为整数分。

## 基线状态

- `GET /healthz` 可用。
- `POST /api/orders`、`GET /api/orders/:id` 可用（只写基础 `orders` 表）。
- `POST /api/orders/:id/pay`、`POST /api/orders/:id/refund` 返回 `501` 和 `NOT_IMPLEMENTED`。
- `GET /api/analytics/revenue` 通过认证后返回 `501` 和 `NOT_IMPLEMENTED`。
- `npm run analytics:rebuild` 存在的脚本直接失败退出（exit code 1），未创建/维护任何物化表。
- `npm run typecheck` 通过。

物化表、退款幂等记录和相应索引尚未建立；做题者需设计、迁移并在 README 中补充说明。

## 表结构（基础表）

`src/db.ts` 创建以下表（均为当前基线 schema）：

- `tenants(id TEXT PRIMARY KEY, name TEXT NOT NULL)`
- `users(tenant_id TEXT, id TEXT, name TEXT, PRIMARY KEY (tenant_id, id))`
- `orders(id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, user_id TEXT, status TEXT, total_cents INTEGER, refunded_amount_cents INTEGER, created_at TEXT, paid_at TEXT)`
  - `status` 取值 `pending | paid | fulfilled | cancelled`，默认 `pending`。
  - `paid`/`fulfilled` 必须有 `paid_at`；其余状态不强制 `paid_at`，但服务创建和统计只使用非空且合法的时间戳。
  - 约束：`total_cents >= 0`、`0 <= refunded_amount_cents <= total_cents`。
  - 索引：`idx_orders_tenant_created (tenant_id, created_at)`、`idx_orders_tenant_paid (tenant_id, paid_at)`、`idx_orders_tenant_user (tenant_id, user_id)`。
- `order_items(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER, product_id TEXT, quantity INTEGER, unit_price_cents INTEGER)`；`quantity > 0`、`unit_price_cents >= 0`。
  - 索引：`idx_order_items_order (order_id)`。

`users.id` 在租户内唯一；订单通过 `(tenant_id, user_id)` 关联用户。连接启用 `PRAGMA foreign_keys = ON`，但基础表没有声明外键约束，关联由服务维护。数据集由评测提供，也可用下文 fixture 生成。直接向原始表导入数据后，必须运行 `analytics:rebuild`（实现后）再查询。

## 认证 stub 与租户上下文

种子服务假定部署在可信网关后，由网关完成真实认证并注入租户头。当前 stub 规则：

- 除 `/healthz` 外，所有路由都要求请求头 `X-Tenant-Id`。
- `X-Tenant-Id` 必须是 `tenants` 表中已存在的 id；缺失或不存在返回 `401`，错误码 `UNAUTHENTICATED`。
- 认证后 tenant 上下文只来自该请求头。查询参数、JSON body、路径参数里的 `tenantId`/`tenant_id` 一律不参与租户选择；不能用来读取或写入其他租户。
- 租户内不存在的订单按 `404 ORDER_NOT_FOUND` 处理，包括读取、支付和退款，不泄露其他租户订单是否存在。

生产环境应由网关验签/令牌化，本 stub 用于统一认证上下文语义。

## 现有路由与响应

所有 JSON 错误使用统一格式：

```json
{ "error": { "code": "ERROR_CODE", "message": "human readable" } }
```

`Order` JSON 对象字段：

```json
{
  "id": 123,
  "tenantId": "tenant-a",
  "userId": "u-1",
  "status": "pending",
  "totalCents": 1000,
  "refundedAmountCents": 0,
  "netRevenueCents": 1000,
  "createdAt": "2024-01-01T00:00:00.000Z",
  "paidAt": null
}
```

### 已有接口

- `GET /healthz` → `200 {"ok":true}`，无需认证。
- `POST /api/orders`（认证）
  - 要求 `content-type: application/json`；body `{userId: string, totalCents: integer >= 0}`。`userId` 必须是当前租户中存在的用户；额外字段（例如 `tenantId`）被忽略。
  - 创建状态为 `pending`、`paid_at = NULL`、`refunded_amount_cents = 0` 的订单。
  - 成功 `201 Order`；非法 body `400 VALIDATION_ERROR`；用户不存在 `404 USER_NOT_FOUND`。
- `GET /api/orders/:id`（认证）→ `200 Order`；不存在/其他租户 `404 ORDER_NOT_FOUND`。
- `POST /api/orders/:id/pay`（认证）→ 基线返回 `501 NOT_IMPLEMENTED`。实现契约见下。
- `POST /api/orders/:id/refund`（认证）→ 基线返回 `501 NOT_IMPLEMENTED`。实现契约见下。
- `GET /api/analytics/revenue`（认证）→ 基线返回 `501 NOT_IMPLEMENTED`。实现契约见下。
- 未匹配路由 `404 NOT_FOUND`。

### 支付与退款（待实现）

`POST /api/orders/:id/pay`：

- 无 body 要求，body 被忽略；租户内订单不存在 `404 ORDER_NOT_FOUND`。
- `pending` → `paid`，写入服务当前 UTC 时间到 `paid_at`，返回 `200 Order`。
- 已经是 `paid` 或 `fulfilled`：幂等成功，返回 `200 Order`，不改变 `paid_at`，不重复计入统计。
- `cancelled`：`409 INVALID_TRANSITION`。

`POST /api/orders/:id/refund`：

- 要求 `content-type: application/json`；body：`{refundId: string (trim 后非空，长度 <= 128), amountCents: positive safe integer}`。
- 租户内订单不存在 `404 ORDER_NOT_FOUND`；订单状态不是 `paid`/`fulfilled` → `409 ORDER_NOT_PAID`。
- `refundId` 的幂等范围是当前租户：同一租户重复提交相同 `refundId` 且订单、金额都相同，返回 `200` 且不重复扣减，`replayed: true`；同一 `refundId` 被用于不同订单或不同金额 → `409 REFUND_ID_REUSED`。
- 累计退款不得超过 `total_cents`；超出（或订单已全额退款后再退）→ `409 REFUND_EXCEEDS_TOTAL`，订单与统计不变。
- 成功时在同一事务内更新 `orders.refunded_amount_cents` 并维护物化数据；退款归属订单原 `paid_at` 所在 UTC 桶。返回 `200`：

```json
{
  "order": { "id": 123, "refundedAmountCents": 300, "netRevenueCents": 700, "status": "paid", "paidAt": "2024-01-31T23:59:00.000Z", "...": "Order 其他字段" },
  "refundId": "r-1",
  "amountCents": 300,
  "replayed": false
}
```

- 非法 body/字段 `400 VALIDATION_ERROR`；非法 JSON `400 INVALID_JSON`；非 JSON content-type `415 UNSUPPORTED_MEDIA_TYPE`。

统计口径固定：仅当前状态为 `paid` 或 `fulfilled` 且 `paid_at` 非空的订单计入；`netRevenueCents = total_cents - refunded_amount_cents`；`orderCount` 按订单数（全额退款仍计 1）；`refundCents` 单列；退款调整回原 `paid_at` 桶。

### 收入分析查询（待实现）

`GET /api/analytics/revenue?from=<ISO8601>&to=<ISO8601>&groupBy=day|week|month&topUsersLimit=N`

- 租户只取认证上下文；忽略查询参数里的 `tenantId`。
- `from`/`to` 必填，接受带时区的 ISO-8601 时刻：`YYYY-MM-DDTHH:mm:ss[.fraction](Z|±HH:MM)`（小数部分可选，按 UTC 归一化）；不接受只有日期、无时区或非法日历值。
- 区间为左闭右开 `[from, to)`，必须 `to > from`。最长跨度 `366 * 24 小时`；恰好 366 天允许，超过返回 `400 RANGE_TOO_LONG`。
- `groupBy` 必填，只能是 `day`、`week`、`month`；不合法 `400 INVALID_GROUP_BY`。
- `topUsersLimit` 缺省 `10`；存在时必须为 1–100 的十进制整数（不接受小数、符号、空串），否则 `400 INVALID_TOP_USERS_LIMIT`。
- 参数校验顺序：`from`/`to` 与顺序 → 跨度 → `groupBy` → `topUsersLimit`。
- 桶对齐：UTC 自然日零点；自然周从周一 00:00 UTC 开始；自然月从当月 1 日 00:00 UTC 开始。返回与 `[from,to)` 相交的所有桶，升序，`bucketStart` 为对应的 UTC 日期字符串 `YYYY-MM-DD`；无数据桶补 0。
- 区间内的订单按实际 `paid_at` 落在 `[from,to)` 过滤；一个桶贡献该桶与区间交集内的所有订单（桶起点可能早于 `from`）。
- `topUsers`：区间内该租户有订单的用户，按 `netRevenueCents` 降序；相同则按 `userId` 的 UTF-8/二进制字典序升序；取前 N；无订单用户不出现；金额单位为分。
- 成功响应：

```json
{
  "summary": { "netRevenueCents": 1700, "orderCount": 3, "refundCents": 100 },
  "buckets": [
    { "bucketStart": "2024-01-01", "netRevenueCents": 1000, "orderCount": 2, "refundCents": 100 },
    { "bucketStart": "2024-02-01", "netRevenueCents": 700, "orderCount": 1, "refundCents": 0 }
  ],
  "topUsers": [
    { "userId": "u-1", "name": "张伟", "netRevenueCents": 1200, "orderCount": 2 }
  ]
}
```

`from` 缺失/非法或 `to <= from` 返回 `400 INVALID_RANGE`。

实现约束：查询不得实时读取/聚合原始 `orders` 或 `order_items`；必须维护预聚合/物化表并用索引访问。写入与物化更新必须同事务或保证写接口成功后立即可查（读己写强一致）。

### 重建物化表（待实现）

`npm run analytics:rebuild -- [--batch-size=N] [--sleep-ms=M]`

- 读取 `DB_PATH` 指向的数据库。
- 从原始表分批重建物化数据；批大小默认取 `ANALYTICS_REBUILD_BATCH_SIZE` 或 `5000`，可用 `--batch-size` 覆盖；`--sleep-ms`（默认 0）在批之间休眠，用于本地验证中断/恢复。
- 幂等可重跑，不能一次把全表载入内存；失败或被中断后再次运行，最终必须与原始表一致。
- 运行时在 stdout 输出 JSON 行：开始 `{"event":"start",...}`，每批 `{"event":"progress","batch":N,"lastOrderId":...}`，完成 `{"event":"done",...}`；退出码 0 表示成功。
- 实现后必须在 README 记录物化表结构、索引、维护方式、重建流程和统计口径。
- 基线脚本尚未实现，会以退出码 1 结束。

## Fixture 生成

`scripts/generate-fixtures.ts` 用于本地生成与评测相似的原始数据，写入基础表（不创建任何分析结果表，也不预置答案）。它要求 `tenants`、`users`、`orders`、`order_items` 均为空，否则退出 1。

```bash
DB_PATH=/tmp/t19.db npm run fixtures:generate -- \
  --orders=20000 --items=60000 --users=2000 --tenants=4 --days=90 --start=2024-01-01 --seed=19
```

参数及默认值（默认即官方规模量级）：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--orders` | `1000000` | 订单数；显式分配 id 1..N |
| `--items` | `3000000` | 订单明细数；若 order 数为 0 则必须为 0 |
| `--users` | `100000` | 用户数 |
| `--tenants` | `8` | 租户数，id 为 `tenant-1`..`tenant-N` |
| `--days` | `366` | 数据覆盖的自然日数 |
| `--start` | `2024-01-01` | 覆盖区间起始 UTC 日期 |
| `--seed` | `1` | 确定性伪随机种子 |

生成规则（确定性）：用户 id 为 `u-{tenant号}-{租户内序号}`，按租户轮流分配；约 80% 订单 `paid`、10% `fulfilled`、5% `pending`、5% `cancelled`，`paid`/`fulfilled` 写入 `paid_at`，部分订单带初始退款；`created_at`/`paid_at` 覆盖 `start` 起 `days` 天。订单明细均匀分配到订单。

生成结束后打印一行 JSON 摘要。生成后若要实现分析查询，请先运行 `npm run analytics:rebuild`。

## 现有导出

- `src/db.ts`：`Database`（类型）、`DEFAULT_DB_PATH`、`openDb(dbPath?)`、`migrate(db)`。
- `src/auth.ts`：`authenticate(db, req)`，返回租户 id 或 `null`。
- `src/orders.ts`：`ORDER_STATUSES`、`OrderStatus`、`OrderRow`、`OrderJson`、`orderToJson(row)`、`getOrderRow(db, tenantId, orderId)`、`createPendingOrder(db, tenantId, userId, totalCents)`。
- `src/server.ts`：HTTP 入口，无命名导出。
- `scripts/generate-fixtures.ts`、`scripts/rebuild-analytics.ts`：独立 Node 脚本入口。

保持这些导出和既有基础表列兼容；新增物化表、索引、辅助模块可自由设计。
