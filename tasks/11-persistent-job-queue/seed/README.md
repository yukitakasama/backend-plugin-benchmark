# 任务种子仓库：持久化任务队列

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务（基线仅提供健康检查与任务查询）；`npm run queue:work` 启动队列 worker。
- `npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。

## 基线代码

- `src/db.ts`：导出 `openDb(dbPath?)` 与 `migrate(db)`，支持 `DB_PATH`。`jobs` 表列：
  `id`、`name`、`payload`、`status`、`attempts`、`max_attempts`、`last_error`、`locked_by`、`locked_until`、`run_at`、`created_at`、`updated_at`。
- `src/queue.ts`：导出 `enqueue(name, payload, options?)`、`registerHandler(name, handler)`、`startWorker(options?)`、`getJob(id)`。基线是进程内内存实现，不写数据库。
- `src/handlers.ts`：向队列注册内置处理器；保留名为 `echo` 的处理器。
- `src/queue-cli.ts`：`npm run queue:work` 的入口，注册 `src/handlers.ts` 并调用 `startWorker`；收到 SIGTERM/SIGINT 时优雅停止。
- `src/server.ts`：`GET /healthz`、`GET /api/jobs/:id`。

## 公开接口与数据契约（测试依赖，请实现并保持）

- `src/queue.ts` 必须导出上述四个函数。`enqueue` 返回字符串 jobId；`getJob` 未找到返回 `null`。
- `enqueue` 的 `options`：`maxAttempts?`、`delayMs?`、`runAt?`。非法 name、不可 JSON 序列化的 payload 或非法 options 必须抛错且不留下记录。重复入队相同 name/payload 视为不同任务。
- `getJob` 返回字段：`id`、`name`、`payload`（已解析的 JSON 值）、`status`、`attempts`、`maxAttempts`、`lastError`、`lockedBy`、`lockedUntil`、`runAt`、`createdAt`、`updatedAt`；时间为毫秒时间戳，无值时用 `null`。`status` 取 `pending`、`running`、`succeeded`、`dead`。`attempts` 是已开始执行的次数（领取时递增）。
- `registerHandler(name, handler)`：`handler(job)` 可为 async；非法 name 或非函数必须抛错。未知 handler 按失败重试，最终进入 `dead`。
- `startWorker(options?)` 返回 `{ workerId, stop(options?): Promise<void> }`；`stop({ drainMs? })` 停止领取新任务，等待在途任务至多 `drainMs`，仍未完成的释放租约回 `pending`。
- 默认值与覆盖：`maxAttempts=5`（`enqueue` 的 options 或 `QUEUE_MAX_ATTEMPTS`）、租约 `leaseMs=30000`（`leaseMs`/`visibilityTimeoutMs` 或 `QUEUE_LEASE_MS`）、退避基数 `backoffBaseMs=200`（或 `QUEUE_BACKOFF_BASE_MS`）、退避上限 `backoffMaxMs=5000`（或 `QUEUE_BACKOFF_MAX_MS`）、轮询 `pollIntervalMs=100`（或 `QUEUE_POLL_MS`）、并发 `concurrency=1`（或 `QUEUE_CONCURRENCY`）、关闭等待 `drainMs=5000`（或 `QUEUE_DRAIN_MS`）、worker id `QUEUE_WORKER_ID`。`startWorker` 选项优先于环境变量。
- 处理失败后：第 n 次失败后的等待为 `min(backoffMaxMs, backoffBaseMs * 2^(n-1))`；当 `attempts >= maxAttempts` 标记 `dead`，保留 `lastError` 与 `attempts`。
- 领取必须原子且跨进程互斥；运行期间续租；崩溃或租约过期后其他 worker 可重领。成功后将 `lockedBy`/`lockedUntil` 清空。
- `jobs` 表至少应有 (status, run_at) 和 (status, locked_until) 上的索引，领取/轮询 SELECT 使用索引，不进行全表扫描。
