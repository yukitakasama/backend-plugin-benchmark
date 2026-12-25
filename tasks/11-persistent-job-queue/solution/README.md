# 参考实现说明

- `src/db.ts`：在 `jobs` 表上增加 `(status, run_at)` 与 `(status, locked_until)` 索引，并将 busy_timeout 调到 10 秒以承受多进程并发。
- `src/queue.ts`：使用 `BEGIN IMMEDIATE` 事务原子领取 pending 或租约已过期的 running 任务；执行期间定时续租；失败按指数退避更新为 pending 或 dead；成功/失败确认均带 `locked_by` 条件，避免失去租约后误确认。
- `startWorker` 限制并发、按轮询间隔领取；`stop()` 先停止领取并等待在途任务至多 `drainMs`，超时后释放仍持有的租约回 pending。
- CLI 与内置 `echo` handler 沿用种子实现，自动使用新队列。
