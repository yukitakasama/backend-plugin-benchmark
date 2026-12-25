# 15 · 零停机数据迁移与双向兼容

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 种子仓库的 `orders` 表当前用浮点 `amount`（元）表示金额，现有 API 和旧代码读写 `amount`。请在线迁移为整数分 `amount_cents`（非负整数），并保持新旧代码与旧数据兼容。
- 新增 `scripts/migrate-amount.ts`，提供 `expand`、`backfill`、`verify`、`contract` 子命令；所有子命令可重复执行，并输出简要可解析的进度/结果。
- `expand`：添加可空 `amount_cents` 列，并保证此阶段之后仅写旧列 `amount` 的旧代码写入（INSERT/UPDATE/批量更新）也会自动同步出正确的 `amount_cents`（数据库触发器或等价机制，规则为 `round(amount * 100)`）。不得漏掉并发写入。
- `backfill --batch=N --sleep-ms=M`：按 N 条一批在独立事务里回填 `amount_cents IS NULL` 的旧行，并持久化进度/检查点；批次之间按 M 毫秒限速；中断后重跑不重复处理已提交批次、不跳过未提交批次、不丢数据。
- 迁移期间两列保持一致：无论通过旧列 `amount` 还是新列 `amount_cents` 写入/修改，最终两列数值等值（`amount = amount_cents / 100`，`amount_cents` 为非负整数分）。旧 API 在各阶段继续可用。
- `verify`：只读比对两列（按四舍五入规则）；存在不一致或仍有 `amount_cents IS NULL` 的行时输出差异样例并以非 0 退出；一致时返回 0。
- `contract`：仅在 `verify` 通过且没有待回填数据时，将 `amount_cents` 设为 NOT NULL（SQLite 可重建表）并创建 `(status, amount_cents)` 索引；保留 `amount` 列和双向同步机制。任何不一致或回填未完成时非 0 退出且不做部分修改；成功路径失败时事务完整回滚。
- 应用 API 读取金额：`amount_cents` 可用时取它，否则由 `amount` 计算；保持原 API 金额字段和单位语义兼容（可新增字段，不得移除/更改旧字段）。写路径保持两列一致。
- 新增 `MIGRATION.md`：各阶段目的、命令、验证方法、失败/回滚方式（可安全重跑或回到阶段开始前状态）。

## 脚本与验收契约

- 迁移脚本通过 `node scripts/migrate-amount.ts <subcommand> [options]` 运行，与服务器共用环境变量 `DB_PATH`（默认 `./data/orders.sqlite`），不依赖外部 npm 包；直接运行 TS（Node 24 类型擦除）。
- 所有子命令结束时（包括失败路径）向 stdout 输出至少一行 JSON（每行一个对象），至少包含字符串字段 `command` 与布尔字段 `ok`（成功为 true、失败为 false）；成功退出码 0，失败退出码非 0。各命令附加字段：
  - `backfill`：`processed`（本次实际回填的行数）、`remaining`（结束时 `amount_cents IS NULL` 的行数）、`batches`（本次提交的批次数）。支持 `--batch=N`（默认 100）与 `--sleep-ms=M`（默认 0），按 `id` 升序分批，每批一个独立事务，批次之间至少等待 M 毫秒；每批只读取/更新该批 N 行，不得一次性把全表加载进内存，需能在受限堆内存（如 `--max-old-space-size=64`）下稳定处理大表。
  - `verify`：`ok`（布尔值）、`mismatches`（问题行数）、`samples`（问题行样例数组，最多若干条）；存在 `amount_cents IS NULL` 或与 `round(amount * 100)` 不一致时 `ok=false` 并退出非 0；只读，不修改数据或 schema。
  - `expand` / `contract`：`ok`（布尔值）。重复执行必须幂等。
- `expand` 之后两列都可作为写入入口：旧代码只写 `amount` 的 INSERT/UPDATE/批量 UPDATE 自动同步 `amount_cents = round(amount * 100)`；新代码只写 `amount_cents` 的 INSERT/UPDATE 自动同步 `amount = amount_cents / 100`（因此 `amount` 列可放宽为可空，但不得删除）。同时写入两列时最终仍需保持一致。同步机制由数据库触发器实现，覆盖多连接并发写入，不能只靠应用层补写。
- `contract` 成功后：`amount_cents` 为 `NOT NULL`（可带默认值以兼容只写 `amount` 的 INSERT），`amount` 列保留，创建名为 `idx_orders_status_amount_cents` 的 `(status, amount_cents)` 索引，保留双向同步触发器；成功后 `verify` 通过且旧代码/旧 API 仍可写入。`contract` 在失败时必须不留下任何部分 schema 或数据修改（整个重建过程在事务中回滚）。
- 应用 API 继续返回原有 `amount` 字段（单位元，值来自 `amount_cents / 100`（若 `amount_cents` 可用）否则旧 `amount`），可额外返回 `amountCents`；写路径保持两列一致。
