# 08 · 慢接口 SQL 优化与消除 N+1

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 种子仓库中 `GET /api/orders?status=&from=&to=&page=&pageSize=` 返回订单列表，当前实现存在慢查询和 N+1（逐单查询客户名与商品数）。保持现有响应字段和结构兼容，优化该接口。
- 参数：`status` 可选精确筛选；`from`/`to` 可选 ISO8601 UTC，筛选 `created_at` 落在 `[from,to)` 的订单；`page` 从 1 开始，`pageSize` 默认 20、最大 100，非法分页返回 400。结果按 `(created_at DESC, id DESC)` 稳定排序。
- 每次请求执行的业务 SQL 次数必须为常数（≤2），不得在循环中查询；只查询当前页需要的订单行，不得把全部订单取回内存再分页。
- 补齐数据库迁移索引：带 `status`/时间范围筛选及仅时间范围筛选的查询必须通过 `orders` 索引完成过滤与 `(created_at DESC, id DESC)` 排序，查询计划不得出现对 `orders` 的全表扫描或 `USE TEMP B-TREE FOR ORDER BY`；`order_items.order_id` 的计数查询须走索引，客户关联也不得退化为全表扫描。空客户（LEFT JOIN）、无商品订单、同一订单多商品时结果必须正确（商品数不能重复计数）。不得改变原响应中的订单字段。
- 在 10 万订单 + 10 万客户 + 30 万订单项的基准数据集上，本地端到端 p95 响应时间 ≤ 250ms。
- 新增 `docs/orders-query-plan.md`，记录优化前后 SQL、`EXPLAIN QUERY PLAN` 关键输出和使用的索引。
