# 17 · 流式大文件导入与断点续传

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 实现订单 CSV 导入服务。CSV 为 UTF-8 的 RFC 4180 单行记录子集：支持 BOM、CRLF/LF、空行忽略、双引号包裹字段、字段内逗号、两个双引号表示一个引号；不支持字段内换行。表头与字段为 `order_id,user_id,amount_cents,currency,status,created_at`；`amount_cents` 为正整数（分），`currency` 为 3 位大写字母，`status` 为 `pending|paid|cancelled`，`created_at` 为 UTC ISO8601（`YYYY-MM-DDTHH:mm:ss[.毫秒]Z`，必须带 `Z`，日期须真实）。
- CLI：`node src/scripts/import-orders.ts <file> [--import-id=<id> --resume]`（`npm run import:orders -- ...` 等价）。首次运行创建导入记录后立即向 stdout 输出一行 `importId=<id>`（32 位小写十六进制），随后开始处理；`--resume` 从该导入的已提交检查点继续，校验文件路径、大小和 mtime（毫秒）未被替换，不符则非 0 退出且 stderr 含 `FILE_CHANGED`、不修改状态。服务与 CLI 共用 `DB_PATH`、`IMPORT_BATCH_SIZE`（默认 1000）、`IMPORT_LEASE_MS`（默认 30000）和 `IMPORT_HEARTBEAT_MS`（默认 1000），完整环境变量与表结构见 README。
- 接口：`GET /api/imports/:id` 返回 `{id,status,fileName,bytesRead,totalBytes,recordsRead,successCount,errorCount,startedAt,finishedAt}`，未知 id 返回 404；`fileName` 为文件 basename（表结构见 README）；`status` 为 `running|completed|failed|interrupted`，`running` 时 `finishedAt` 为 `null`，完成时 `bytesRead = totalBytes`。`recordsRead` 是已读取的 CSV 数据记录数（含校验失败，不含表头和空行）；完成时 `recordsRead = successCount + errorCount`。记录应在创建后即输出 importId（即使随后失败）。
- 必须真正流式：禁止 `readFile`/`readFileSync` 整文件载入，禁止把所有记录留在内存；有界缓冲读取，按固定批次（默认 1000 条，可配置）在一个事务中提交合法订单、错误记录和导入进度/检查点；批次提交前对读取施加背压。在 `node --max-old-space-size=128` 下处理 1,000,000 行（约 ≥100MB）不 OOM，峰值 RSS 有界。
- 校验：表头必须是第一条物理行去掉可选 BOM 与行尾 CR 后的 `order_id,user_id,amount_cents,currency,status,created_at`，否则状态 `failed` 并非 0 退出；CSV 行必须是单行 RFC 4180 子集（引号包裹、字段内逗号、`""` 转义、无字段内换行），未闭合引号/引号后有多余字符/未加引号字段含双引号均算引号错误。字段数、`order_id`/`user_id` 非空、金额（正整数且为 JS 安全整数）、币种（3 位大写）、状态、时间（`YYYY-MM-DDTHH:mm:ss[.毫秒]Z`，日期须真实）非法，以及重复 `order_id`（库中已有或同文件先前已成功入库）写入 `import_errors(import_id, record_no, line_no, reason, raw_excerpt)` 并跳过；`record_no` 从 1 起计数据记录（不含表头、空行），`line_no` 从 1 起计物理行（表头算第 1 行、空行计入），`raw_excerpt` 是去掉行结束符的原文截断到 200 字符；空行不计数、不记错误。超长行（超过 65536 字节仍无换行，例如引号未闭合）可记为一条错误并跳过或使导入失败（失败须已创建记录并标记 `failed`/`interrupted`），不得无限增长缓冲。
- 文件并发：同一规范化绝对路径（`fs.realpathSync`）同时只允许一个活跃（`running` 且租约未过期）导入；另一个并发 CLI 立即非 0 退出且 stderr 含 `IMPORT_CONFLICT`。不同文件可并行。`--resume` 可接管同一 importId 的崩溃遗留导入（租约已过期），但不得抢占仍活跃的进程（用心跳/租约判断），否则同样非 0 退出且 stderr 含 `IMPORT_CONFLICT`。
- 崩溃与失败：每批次的合法订单、错误记录和进度/检查点必须同事务；任何 DB 写入失败当前批次整体回滚、检查点不前进，进程非 0 退出并标记 `interrupted`；任意时刻被杀后，已提交批次不重复、不丢失；`--resume` 完成后计数正确且无重复订单/错误。合法订单按 CSV 解析值原样写入 `orders`（`created_at` 保留原字符串，`amount_cents` 存整数）。
- 提供 README：表结构、CSV 规则、CLI 用法、进度接口、并发锁和恢复行为。评测机上 1,000,000 行导入（文件生成时间不计）不超过 10 分钟。
