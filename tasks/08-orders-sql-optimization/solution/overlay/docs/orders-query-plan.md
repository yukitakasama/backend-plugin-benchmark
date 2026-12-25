# 订单列表查询优化记录

## 索引（`src/db.ts` 的 `migrate` 创建）

- `idx_orders_status_created_id (orders.status, orders.created_at, orders.id)`：状态筛选 + 时间范围 + `ORDER BY created_at DESC, id DESC`。
- `idx_orders_created_id (orders.created_at, orders.id)`：无状态筛选时按时间范围与排序直接走索引。
- `idx_orders_customer_id (orders.customer_id)`：关联客户时使用。
- `idx_order_items_order_id (order_items.order_id)`：关联商品数（覆盖索引）使用。

## 优化前

基线每次请求先执行一次列表查询，再在 `for` 循环里逐单执行客户名与商品数查询（N+1）。

```sql
SELECT id, customer_id AS customerId, status, total_cents AS totalCents, created_at AS createdAt
FROM orders WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?;

SELECT name FROM customers WHERE id = ?;          -- 每单一次
SELECT COUNT(*) AS count FROM order_items WHERE order_id = ?; -- 每单一次
```

基线 `EXPLAIN QUERY PLAN` 关键输出（无索引）：

```text
SCAN orders
USE TEMP B-TREE FOR ORDER BY
```

```text
SCAN order_items
```

## 优化后

每次请求固定 2 条业务 SQL：一条 `COUNT(*)` 求 total，一条带 `LIMIT/OFFSET` 的分页查询。
分页查询用 `LEFT JOIN customers` 取客户名，并用相关子查询 `(SELECT COUNT(*) FROM order_items WHERE order_items.order_id = orders.id)` 取商品数，避免逐单查询和重复计数；只取当前页需要的行。

```sql
SELECT COUNT(*) AS total FROM orders WHERE status = ? AND created_at >= ? AND created_at < ?;

SELECT orders.id, orders.customer_id AS customerId, customers.name AS customerName,
       orders.status, orders.total_cents AS totalCents, orders.created_at AS createdAt,
       (SELECT COUNT(*) FROM order_items WHERE order_items.order_id = orders.id) AS itemCount
FROM orders LEFT JOIN customers ON customers.id = orders.customer_id
WHERE orders.status = ? AND orders.created_at >= ? AND orders.created_at < ?
ORDER BY orders.created_at DESC, orders.id DESC LIMIT ? OFFSET ?;
```

优化后 `EXPLAIN QUERY PLAN` 关键输出：

```text
SEARCH orders USING INDEX idx_orders_status_created_id (status=? AND created_at>? AND created_at<?)
SEARCH customers USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
CORRELATED SCALAR SUBQUERY 1
SEARCH order_items USING COVERING INDEX idx_order_items_order_id (order_id=?)
```

无状态筛选、仅有时间范围时：

```text
SEARCH orders USING INDEX idx_orders_created_id (created_at>? AND created_at<?)
SEARCH customers USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
CORRELATED SCALAR SUBQUERY 1
SEARCH order_items USING COVERING INDEX idx_order_items_order_id (order_id=?)
```

商品数相关子查询与按订单查客户均命中索引，不再出现顶层全表扫描或临时排序。
