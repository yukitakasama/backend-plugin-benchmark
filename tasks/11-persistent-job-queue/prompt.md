# 11 · 持久化任务队列与失败重试

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 基于 SQLite 实现持久化任务队列，支持多 worker 并发与崩溃恢复。导出 `enqueue(name, payload, options?)`、`registerHandler(name, handler)`、`startWorker(options)`、`getJob(id)`；提供 CLI `npm run queue:work`。
- 任务入队立即写库并返回 jobId。默认 `maxAttempts=5`、可见性超时/租约 30 秒、退避基数 200ms、退避上限 5 秒；这些值可通过 options/环境变量覆盖以便测试。
- 领取必须原子：同一未过期租约只能被一个 worker 获得；运行期间续租；成功后标记 succeeded。处理抛错按指数退避重试，达到最大次数进入 dead，保留 `lastError` 与 `attempts`。
- 投递语义为至少一次：worker 在执行中崩溃，租约过期后其他 worker 必须能重领；确认前崩溃允许重做，但正常并发下不得重复领取同一个未过期任务。测试处理器会用 jobId 幂等记录副作用。
- 优雅关闭：停止领取新任务，等待在途任务（有上限）；未确认的任务要安全释放租约以便恢复。
- `getJob` 返回 status、attempts、lastError、lockedBy、lockedUntil、runAt 等字段；领取/轮询 SQL 使用合适索引，空队列轮询不得持续全表扫描。
- 仅使用 SQLite，不引入外部消息服务。

## 接口与数据契约

详细约定见 `seed/README.md`。以下名称是测试依赖的公开契约：

- `src/queue.ts` 导出 `enqueue`、`registerHandler`、`startWorker`、`getJob`；`src/handlers.ts` 保留内置 `echo` 处理器；`npm run queue:work` 运行 `src/queue-cli.ts` 并注册 `src/handlers.ts`。
- 环境变量：`DB_PATH`、`QUEUE_MAX_ATTEMPTS`、`QUEUE_LEASE_MS`、`QUEUE_BACKOFF_BASE_MS`、`QUEUE_BACKOFF_MAX_MS`、`QUEUE_POLL_MS`、`QUEUE_CONCURRENCY`、`QUEUE_DRAIN_MS`、`QUEUE_WORKER_ID`。
- `enqueue(name, payload, options?)` 返回字符串 jobId；`options` 支持 `maxAttempts`、`delayMs`、`runAt`；`getJob(id)` 返回含 `id/name/payload/status/attempts/maxAttempts/lastError/lockedBy/lockedUntil/runAt/createdAt/updatedAt` 的对象或 `null`；status 为 `pending|running|succeeded|dead`；`payload` 为解析后的 JSON 值，时间为毫秒。
- `startWorker(options?)` 返回 `{ workerId, stop(options?): Promise<void> }`；`stop({ drainMs? })` 停止领取、等待在途至多 `drainMs`，仍未完成时释放租约回 pending。`startWorker` 支持 `workerId`、`concurrency`、`pollIntervalMs`、`leaseMs`（或 `visibilityTimeoutMs`）、`backoffBaseMs`、`backoffMaxMs`、`drainMs`。
- 第 n 次失败后等待 `min(backoffMaxMs, backoffBaseMs * 2^(n-1))`；`attempts` 为已开始执行次数；达到 `maxAttempts` 进入 `dead`。未知 handler 视为失败重试直至 dead。
- `jobs` 表保留 `src/db.ts` 中的列，并建立 `(status, run_at)` 与 `(status, locked_until)` 索引；领取/轮询查询必须走索引。
