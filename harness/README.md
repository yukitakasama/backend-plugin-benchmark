# Harness 使用说明

所有命令在题库仓库根目录运行（先执行 `npm install` 安装 TypeScript 类型检查依赖）。

## 命令

### `node harness/stage-task.mjs <task-id> [--out <dir>]`

创建一个只含 `seed/` 的工作区。`--out` 必须在题库仓库外；不传时在 `~/.dsh-bench/workspaces/` 下创建随机目录（可用 `BENCH_WORKSPACES` 环境变量改父目录）。输出 JSON：`taskId`、`workdir`、`prompt`（题库中 prompt 文件路径）、`files`。

### `node harness/run-tests.mjs <task-id> --workdir <dir> [--scale=full|smoke] [--timeout-ms N] [--keep-tmp]`

在已经过被测代理修改的工作区上运行该题的隐藏测试（`node:test`，串行执行测试文件）。

- 默认 `--scale=full`；`--scale=smoke` 缩小重任务数据规模。
- 测试使用独立临时 `DB_PATH`/`DATA_DIR`、本机随机端口；每次运行在临时目录生成日志，结束时清理（`--keep-tmp` 保留）。
- 输出 JSON：`taskId`、`scale`、`workdir`、`passed`、`exitCode`、`timedOut`、`durationMs`、`testFiles`、`logPath`；失败时将输出末尾打印到 stderr。
- 退出码 0 当且仅当全部测试通过且未超时。

### `node harness/validate.mjs <task-id>|--all [--scale=smoke|full] [--solution-only] [--baseline-full] [--keep]`

题库自检：在仓库外临时目录搭建 seed 工作区和参考解工作区。

- 默认检查：seed（基线）隐藏测试必须失败且不能超时；参考解应用 `solution/overlay/` 后 `tsc --noEmit` 通过且隐藏测试全部通过。
- smoke 下默认两个都跑；full 下默认只验证参考解（`--baseline-full` 可额外验证 seed）。
- `--solution-only` 跳过 seed 检查。
- `--keep` 保留临时工作区，便于排查失败；`.bench-results/` 始终保留测试日志。

### `node harness/check-isolation.mjs`

检查每题 prompt/meta/tests/solution 存在、prompt 不包含隐藏验收段或测试/答案文件引用、stage 后的工作区只包含 seed 文件（不含 prompt/tests/solution/meta）。

### `node harness/typecheck-all.mjs [--seeds-only] [--solutions-only]`

对全部 seed 和参考解做 TypeScript 类型检查。`npm run typecheck` 等价于不带参数运行。

## 测试 helper（`harness/lib/bench.mjs`）

隐藏测试（`tasks/<id>/tests/*.test.mjs`）通常使用：

- `startServer({entry, env, nodeArgs})`：用随机空闲端口启动 `src/server.ts`，等待 `/healthz` 就绪，返回 `{baseUrl, port, child, dbPath, dataDir, stop(), cleanupData(), stdout, stderr}`。默认传入临时 `PORT/DB_PATH/DATA_DIR`。
- `request(baseUrl, path, {method, headers, json, body, rawBody, timeoutMs})`：fetch 封装，返回 `{status, headers, text, json, res}`。
- `buildMultipart({fields, files})`：构造 multipart 请求。
- `getFreePort()`, `waitFor(fn, {timeoutMs})`, `sleep(ms)`, `scaleN(smoke, full)`, `isSmoke`, `WORKDIR`, `SCALE`。
- `runCommand(command, args, {cwd, env, timeoutMs, input})`：子进程运行并收集输出，返回 `{code, signal, stdout, stderr, timedOut, durationMs}`；`runNpm(script, args, options)` 运行 `npm run`。
- `spawnBackground(command, args, {cwd, env})`：后台进程（队列 worker、CLI 等），返回 `{child, exitPromise, kill(), stdout, stderr}`。
- `importWorkspace(relativePath)`：动态 import 工作区中的 TS/JS 模块（例如 `src/queue.ts`）。
- `sqlTraceArgs(env)` / `readSqlTrace` / `countSqlTrace`：用 `--import harness/lib/sqlite-trace.mjs` 预加载对 `node:sqlite` 的 prepare/exec 计数（任务 08 等使用）。用法：`const trace = sqlTraceArgs({});` 然后 `startServer({nodeArgs: trace.nodeArgs, env: trace.env})`，请求前后调用 `countSqlTrace(trace.tracePath)`。
- `getTmpDir()`, `removeDir(dir)`：测试临时目录管理（测试进程的 `TMPDIR`/`BENCH_TMP_DIR` 已指向本次运行专用目录）。
- `randomEmail()`, `randomText(bytes)`。

写测试时注意：

- 不把测试文件、断言或答案放进 `seed/`；不在 prompt 中引用 solution。
- 清理启动的子进程（`try/finally` 中调用 `server.stop()`），避免测试结束时残留端口/进程。
- 测试只依赖 prompt 与 seed README 中的公开契约；不要断言内部函数名或未在文档中承诺的实现细节。
- 性能/耗时断言只在 full 模式下做硬门槛，并使用合理余量。