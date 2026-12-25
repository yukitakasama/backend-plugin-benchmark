# 金额在线迁移指南（amount → amount_cents）

目标：把订单金额从浮点 `amount`（元）在线迁移为整数分 `amount_cents`，迁移各阶段新旧代码与旧数据都可用，任何阶段可安全重跑。

## 阶段与命令

所有命令在仓库根目录执行，使用 `DB_PATH` 指向目标数据库（默认 `./data/orders.sqlite`），stdout 输出一行 JSON 结果，失败退出码非 0。

1. **expand（扩展）**：`node scripts/migrate-amount.ts expand`
   - 在单个 `BEGIN IMMEDIATE` 事务中重建 `orders` 表：新增可空 `amount_cents` 列，`amount` 放宽为可空（以支持只写 `amount_cents` 的新代码插入）。
   - 创建 4 个数据库触发器：INSERT/UPDATE `amount` 时自动写 `amount_cents = round(amount * 100)`；INSERT/UPDATE `amount_cents` 时自动写 `amount = amount_cents / 100.0`；同时规范两列相等。
   - 因为 DDL 与触发器在同一个写事务中提交，并发旧代码写入要么在提交前等待、要么在提交后命中触发器，不会漏写 `amount_cents`。
   - 可重复执行：`amount_cents` 已存在时只补齐缺失触发器。

2. **backfill（回填）**：`node scripts/migrate-amount.ts backfill --batch=100 --sleep-ms=0`
   - 按 `id` 升序每次读取 `amount_cents IS NULL` 的 `--batch` 行，在独立事务里更新该批并更新检查点。
   - 检查点持久化在 `migration_checkpoints` 表（`name='backfill'`、`last_id`、`processed_total`、`updated_at`），与批次更新同事务提交。
   - 批次之间若仍有待回填行，等待 `--sleep-ms` 毫秒限速。
   - 中断（失败或 SIGKILL）后重跑只会处理仍是 NULL 的行，已提交批次不会重复处理，未提交批次整体回滚后会被重新拾取。
   - 输出 JSON：`{"command":"backfill","ok":true,"processed":N,"remaining":M,"batches":B}`。

3. **verify（校验）**：`node scripts/migrate-amount.ts verify`
   - 只读查询，不修改任何 schema 或数据。
   - 检查 `amount_cents IS NULL`、`amount_cents < 0`、`amount IS NULL`、`amount_cents != round(amount * 100)` 的行。
   - 输出 JSON：`{"command":"verify","ok":true|false,"mismatches":N,"samples":[...]}`；不一致时退出码 1。

4. **contract（收口）**：`node scripts/migrate-amount.ts contract`
   - 先做与 verify 相同的只读检查，存在未回填/不一致行时直接失败，不写数据库。
   - 成功后在一个事务里重建 `orders`：`amount_cents INTEGER NOT NULL DEFAULT 0`（默认值 0 使只写 `amount` 的旧 INSERT 继续可用，触发器随后按 `round(amount*100)` 修正）、保留 `amount` 列、创建 `idx_orders_status_amount_cents (status, amount_cents)` 索引并重建 4 个双向同步触发器。
   - 重建、建索引、建触发器全在同一事务中；任何一步失败（例如索引名冲突）整体 `ROLLBACK`，schema 与数据回到开始前状态。
   - 已收口时重复执行只校验并补齐触发器/索引，幂等。

## 验证方法

```bash
node scripts/migrate-amount.ts expand
node scripts/migrate-amount.ts backfill --batch=100 --sleep-ms=0
node scripts/migrate-amount.ts verify        # 期望退出码 0、ok=true
node scripts/migrate-amount.ts contract
node scripts/migrate-amount.ts verify        # 收口后仍应通过
```

也可以随时用应用 API 检查兼容性：`POST /api/orders {"amount":12.34}` 后 `GET /api/orders/:id` 应返回 `amount=12.34`（并带 `amountCents=1234`）。

## 失败与回滚

- **expand 失败**：事务回滚，数据库回到阶段开始前 schema；修复原因后直接重跑 expand。
- **backfill 失败/被中断**：失败批次事务回滚，检查点保持在最后成功批次；直接重跑 backfill 即可从剩余 NULL 行继续，无需清理。如需完全回到 expand 之后状态，可回滚已回填列：`UPDATE orders SET amount_cents = NULL;` 并重置检查点表（仅在未执行 contract 时）。
- **verify 失败**：只读，不产生副作用；按输出样例行修复数据或重新 backfill 后重跑。
- **contract 失败**：整个重建事务回滚（包括删除的触发器、临时表、索引），数据库保持阶段开始前状态；解决冲突（如预占的索引名 `idx_orders_status_amount_cents`）后重跑。
- **回到阶段开始前**：expand 前有旧表备份需求时可直接使用 SQLite 的 `VACUUM INTO` 或备份文件；expand/contract 的事务保证失败时自动回到发起命令前状态；收缩后的 schema 仍保留旧 `amount` 列与双向触发器，旧 API 和旧 SQL 可继续工作。
