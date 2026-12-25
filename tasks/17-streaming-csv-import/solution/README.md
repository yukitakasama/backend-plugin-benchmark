# 参考解说明

实现集中在 `src/scripts/import-orders.ts`（种子里的 `src/db.ts` 与 `src/server.ts` 已提供表结构和进度查询路由，未改动）。

- **流式读取**：`fs.createReadStream`（`highWaterMark: 64KB`）配合 `for await`，按字节定位换行符，单行缓冲上限 64KB；每行解析后只保留在最多 `IMPORT_BATCH_SIZE` 条的待提交批次中，批次提交后再继续读取，形成背压。超长行截取前 800 字节前缀作为 `raw_excerpt`，跳至下一换行并记为 `ROW_TOO_LONG` 错误。
- **CSV 解析/校验**：手工单行状态机支持 BOM、CRLF/LF、空行、引号包裹、字段内逗号和 `""` 转义；金额、币种、状态、UTC 时间及非空订单/用户字段严格校验；重复 `order_id` 通过 `orders.order_id` 唯一约束与 `INSERT OR IGNORE` 判定（跨批次和库中已有都覆盖）。
- **批次事务与检查点**：每个批次用一个 `BEGIN IMMEDIATE` 事务写入合法 `orders`、`import_errors` 和 `imports` 进度（`bytes_read/records_read/success_count/error_count/next_byte_offset/next_line_no`）；异常整批回滚，检查点不前进，状态置 `interrupted` 并以非 0 退出。恢复时从 `next_byte_offset` 和 `next_line_no` 继续。
- **租约与并发**：`imports.owner_pid` 与 `lease_expires_at`（epoch 毫秒）表示活跃租约；创建或接管导入在 `BEGIN IMMEDIATE` 事务中检查同一 `fs.realpathSync` 路径的活跃记录，并用定时器心跳续租。活跃冲突返回 `IMPORT_CONFLICT`；`--resume` 校验路径、大小和整数毫秒 `mtime`，不符返回 `FILE_CHANGED` 且不修改记录。
- **完成**：最后一批与 `status='completed'`、`bytes_read=total_bytes`、`finished_at` 在同一事务（若刚好在批次边界则补一个完成事务），完成时可被 `--resume` 幂等识别。
- 验证：`npm run typecheck` 通过；基线 `src/scripts/import-orders.ts` 只是未实现占位。
