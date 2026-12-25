# 参考解：订单列表 SQL 优化与消除 N+1

- `overlay/src/db.ts`：`migrate` 保留原表结构，新增 `idx_orders_status_created_id`、`idx_orders_created_id`、`idx_orders_customer_id`、`idx_order_items_order_id` 索引。
- `overlay/src/server.ts`：每次请求固定两条业务 SQL（`COUNT(*)` 加 `LIMIT/OFFSET` 分页查询）；用 `LEFT JOIN customers` 和带索引的相关子查询取客户名、商品数，去除循环查询；保持响应字段、排序、`from`/`to` 左闭右开与分页校验不变。
- `overlay/docs/orders-query-plan.md`：记录优化前后 SQL 与 `EXPLAIN QUERY PLAN` 输出。
