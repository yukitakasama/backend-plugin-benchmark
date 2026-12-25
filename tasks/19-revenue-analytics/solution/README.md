# 任务 19 参考实现

`overlay/` 覆盖种子仓库文件后即可通过 `npm run typecheck` 并提供完整功能。

## 方案摘要

- 物化表：`analytics_daily`（tenant+UTC 日）、`analytics_user_daily`（tenant+日+用户）、`analytics_user_month`（tenant+月+用户）、`analytics_order_facts`（订单级事实，只用于区间两端的非整日边界），另加 `refunds` 幂等表。
- 查询：完整 UTC 日走 `analytics_daily`，非零点的 `from`/`to` 边界走 `analytics_order_facts` 的覆盖索引；TopUsers 合并月汇总、日汇总与边界事实后在 SQLite 内分组排序取前 N，再按主键取用户名称。查询不读取 `orders`/`order_items`。
- 写入：支付/退款与物化更新在同一 `BEGIN IMMEDIATE` 事务内完成；退款按租户 `refundId` 幂等并限制累计金额不超过订单总额，退款调整原 `paid_at` 桶。
- 重建：`scripts/rebuild-analytics.ts` 单事务、按订单主键分批聚合，清空后重算，支持 `--batch-size`/`--sleep-ms`；失败或中断回滚，重跑最终一致。

## 文件

- `overlay/src/db.ts`：schema 与索引。
- `overlay/src/time.ts`：时间解析与 UTC 桶拆分。
- `overlay/src/analytics.ts`：收入查询。
- `overlay/src/orders.ts`：支付/退款事务。
- `overlay/src/errors.ts`：HTTP 错误类型。
- `overlay/src/server.ts`：路由与校验。
- `overlay/scripts/rebuild-analytics.ts`：重建脚本。
- `overlay/README.md`：运行方式、契约、物化表设计、索引、维护与口径。

## 运行

```bash
npm start
npm run typecheck
npm run analytics:rebuild -- --batch-size=10000
npm run fixtures:generate -- --orders=20000 --items=60000 --users=2000 --tenants=4 --days=90
```

数据库路径通过 `DB_PATH` 指定；默认 `data/app.db`。详见 `overlay/README.md`。