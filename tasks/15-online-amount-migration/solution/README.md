# 参考解：零停机金额迁移（amount → amount_cents）

- `overlay/scripts/migrate-amount.ts`：实现 `expand` / `backfill` / `verify` / `contract` 四个可重跑子命令，均输出单行 JSON。
  - `expand` 在 `BEGIN IMMEDIATE` 事务里重建表（新增可空 `amount_cents`、`amount` 可空）并安装 4 个双向同步触发器（INSERT/UPDATE 两个方向），保证并发旧代码写入也能同步；重复执行幂等。
  - `backfill` 按 id 升序 `SELECT ... WHERE amount_cents IS NULL ORDER BY id LIMIT batch`，每批一个事务，同时写入持久化检查点表 `migration_checkpoints`；批次之间按 `--sleep-ms` 限速，失败/被杀后重跑只处理剩余 NULL 行。
  - `verify` 只读比对 `amount_cents IS NULL / amount IS NULL / 负数 / != round(amount*100)`，输出样例并以退出码表示结果。
  - `contract` 先校验，再在单个事务中重建为 `amount_cents INTEGER NOT NULL DEFAULT 0`、保留 `amount`、创建 `idx_orders_status_amount_cents (status, amount_cents)` 并重建触发器；任何失败整体回滚，重复执行幂等。
- `overlay/src/server.ts`：每个请求动态探测 `amount_cents` 列；读取时优先用 `amount_cents / 100`，无该列或为 NULL 时回退旧 `amount`；写入时若列存在则同时写两列（由触发器兜底保持一致），不存在则只写旧列；响应保留旧 `amount` 字段并附加 `amountCents`。
- `overlay/MIGRATION.md`：阶段目标、命令、验证方法、失败/回滚与重跑说明。
