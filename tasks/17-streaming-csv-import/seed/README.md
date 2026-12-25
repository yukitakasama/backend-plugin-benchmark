# 订单 CSV 流式导入服务（种子仓库）

运行环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`，无外部运行时依赖。

## 运行与配置

- `npm start` / `npm run dev`：启动 HTTP 服务（`node src/server.ts`）。
- `npm run typecheck`：类型检查（`tsc --noEmit`）。
- `npm run import:orders -- <file> ...`：等价于 `node src/scripts/import-orders.ts <file> ...`。
- 服务与 CLI 共用环境变量：`PORT`（默认 `3000`）、`HOST`（默认 `127.0.0.1`）、`DB_PATH`（默认 `./data/app.sqlite`）。
- 导入相关环境变量：`IMPORT_BATCH_SIZE`（默认 `1000`，每批数据记录数，正整数）、`IMPORT_LEASE_MS`（默认 `30000`，运行中导入的租约时长，毫秒）、`IMPORT_HEARTBEAT_MS`（默认 `1000`，心跳更新间隔，毫秒）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。

## 现有路由

- `GET /api/imports/:id`：查询导入进度，返回 `{id,status,fileName,bytesRead,totalBytes,recordsRead,successCount,errorCount,startedAt,finishedAt}`。不存在返回 `404 {"code":"NOT_FOUND","message":"..."}`。
- `GET /healthz`：健康检查。

## 现有数据库表

- `orders`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`order_id TEXT NOT NULL UNIQUE`、`user_id TEXT NOT NULL`、`amount_cents INTEGER NOT NULL`、`currency TEXT NOT NULL`、`status TEXT NOT NULL`、`created_at TEXT NOT NULL`。
- `imports`：`id TEXT PRIMARY KEY`、`status TEXT NOT NULL`、`file_name TEXT NOT NULL`、`file_path TEXT NOT NULL`、`total_bytes INTEGER NOT NULL`、`bytes_read INTEGER NOT NULL`、`records_read INTEGER NOT NULL`、`success_count INTEGER NOT NULL`、`error_count INTEGER NOT NULL`、`started_at TEXT NOT NULL`、`finished_at TEXT`、`next_byte_offset INTEGER NOT NULL`、`next_line_no INTEGER NOT NULL`、`file_mtime_ms INTEGER NOT NULL`、`owner_pid INTEGER`、`lease_expires_at INTEGER`（epoch 毫秒）。
- `import_errors`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`import_id TEXT NOT NULL`、`record_no INTEGER NOT NULL`、`line_no INTEGER NOT NULL`、`reason TEXT NOT NULL`、`raw_excerpt TEXT NOT NULL`，并有 `UNIQUE(import_id, record_no)`。

`src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名以及对 `DB_PATH` 的支持。

## 待实现的导入契约

### CLI 与并发/恢复

- 命令：`node src/scripts/import-orders.ts <file> [--import-id=<id> --resume]`（`npm run import:orders -- <file> ...` 等价）。
- 首次运行在 `imports` 创建记录后立即在 stdout 输出一行 `importId=<id>`（`id` 为 32 位小写十六进制字符串），随后开始处理；即使后续失败也已输出该行。`--resume` 成功接管后也输出同样的行。stdout 只要求包含该行，诊断信息写 stderr。
- 正常完成退出码 0；失败、冲突或文件不符退出码非 0。
- 创建导入记录时：`file_name` 为文件 basename，`file_path` 为 `fs.realpathSync` 得到的规范化绝对路径，`total_bytes` 为该时刻文件大小，`file_mtime_ms` 为文件 `mtime` 的整数毫秒。
- `--resume --import-id=<id>`：使用已有导入记录，校验文件路径、大小与 `mtime`（毫秒）未变化（不符时 stderr 含 `FILE_CHANGED`，退出非 0 且不修改该导入状态）；从已提交检查点继续。若该导入仍活跃（状态 `running` 且租约未过期）则 stderr 含 `IMPORT_CONFLICT` 并退出非 0。
- 同一规范化绝对路径（`fs.realpathSync` 解析后的路径）已有活跃导入时，新导入立即退出非 0，stderr 含 `IMPORT_CONFLICT`；不同文件可并行。租约过期的 `running` 记录视为崩溃遗留，可由 `--resume` 接管。
- 导入过程中定期更新 `owner_pid` 与 `lease_expires_at`（心跳）。正常完成或失败/中断时释放租约。
- 导入状态：`running`、`completed`、`failed`、`interrupted`。`completed/failed/interrupted` 写入 `finished_at`，`running` 时为 `null`。完成时 `bytesRead=totalBytes` 且 `recordsRead=successCount+errorCount`。
- 失败语义：表头不匹配时状态 `failed`；数据库写入/读取失败时当前批次整体回滚、检查点不前进、退出非 0 并标记 `interrupted`。

### CSV 规则

- UTF-8；可带文件起始 BOM；行结束符 CRLF 或 LF；忽略空行（去掉行尾 `\r` 后长度为 0 的行），空行不计入 `recordsRead` 也不记错误。
- 表头是第一条物理行（去掉 BOM 和行尾 `\r` 后必须精确等于 `order_id,user_id,amount_cents,currency,status,created_at`），否则导入 `failed` 并退出非 0。
- 数据行是单行 RFC 4180 子集：支持双引号包裹字段、字段内逗号、`""` 表示字面 `"`；不支持字段内换行。未闭合引号、闭合引号后紧跟非逗号字符、未加引号字段中出现双引号都算引号错误。
- 每行恰好 6 个字段：`order_id,user_id,amount_cents,currency,status,created_at`。`order_id`、`user_id` 非空；`amount_cents` 为正整数（仅数字且 ≥1，且在 JS 安全整数范围内）；`currency` 为 3 位大写字母；`status` 为 `pending|paid|cancelled`；`created_at` 为 UTC ISO8601：`YYYY-MM-DDTHH:mm:ss[.毫秒]Z`（必须带 `Z`，日期时间须真实存在）。
- 非法记录以及重复 `order_id`（`orders` 中已存在或本文件先前已成功入库）写入 `import_errors` 并跳过。`record_no` 是数据记录序号（从 1 开始，不含表头与空行）；`line_no` 是物理行号（从 1 开始，表头算第 1 行，空行计入行号）；`raw_excerpt` 是该行去掉行结束符后的原文，截断到 200 个字符。
- 超过 65536 字节仍未遇到换行的行必须安全处理：可记为一条错误（`raw_excerpt` 取该行前 200 字符）并跳至该行结束，或使导入失败；不得无限缓冲或崩溃。

### 流式、批次与事务

- 必须流式读取文件：不得用 `readFile`/`readFileSync` 整文件载入，不得把所有记录留在内存；有界缓冲并受背压约束。在 `node --max-old-space-size=128` 下处理约 100MB / 1,000,000 行不能 OOM。
- 按固定批次（`IMPORT_BATCH_SIZE`，默认 1000）在一个数据库事务中提交该批的合法 `orders`、`import_errors` 以及 `imports` 进度/检查点；批次内任一写入失败则整批回滚、检查点不前进、退出非 0、状态 `interrupted`。`--resume` 从已提交检查点继续，不重复、不遗漏，最终计数正确且 `import_errors` 无重复。
- 合法订单按 CSV 解析值原样写入 `orders`：`order_id`、`user_id`、`currency`、`status`、`created_at` 为字符串（`created_at` 保留原文，不重格式化），`amount_cents` 存为整数。
- `import_errors.reason` 为非空字符串，说明该条记录被跳过的原因。
