# 任务种子仓库：事件服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。
- 错误响应统一为 `{"code":"...","message":"..."}`。

## 现有路由

- `GET /api/events`：返回全部事件。基线响应为 `{"items":[{"id":number,"type":string,"payload":any,"created_at":string}]}`（按 `id` 升序，未分页，忽略 `limit`/`cursor`）。
- `POST /api/events`：创建事件，要求 JSON body `{"type":string,"payload"?:any,"createdAt"?:string}`；`createdAt` 为 ISO 8601 字符串，省略时取当前时间；成功返回 201 和事件对象 `{"id","type","payload","created_at"}`。
- `POST /api/_seed-events`：测试辅助路由，body `{"events":[{"type":string,"payload"?:any,"createdAt"?:string}]}`，批量插入并在同一事务提交，成功返回 201 `{"inserted":number}`。
- `DELETE /api/_seed-events`：测试辅助路由，清空 `events` 表，返回 200 `{"deleted":number}`。
- `GET /healthz`：健康检查。
- 请保留上述测试辅助路由及其行为。

## 分页契约（题目要求）

- `GET /api/events` 按 `(created_at DESC, id DESC)` 排序，成功返回 `200 {"items":[...],"nextCursor":string|null}`；事件对象字段保持 `id`、`type`、`payload`、`created_at` 不变，顶层只新增 `nextCursor`。
- `limit` 缺省为 20，必须是 1–100 的整数；非法返回 `400 {"code":"INVALID_LIMIT","message":"..."}`。
- `cursor` 是不透明字符串；服务端必须校验其完整性（例如使用签名），不能只做无校验解码，更不能把未校验的 cursor 直接拼接进 SQL。格式非法或被篡改返回 `400 {"code":"INVALID_CURSOR","message":"..."}`。
- 仅当还有更多数据时 `nextCursor` 为字符串；没有更多数据、空表，或合法 cursor 已位于末尾之后（即使它指向的记录已不存在）时，返回空 `items` 和 `nextCursor: null`。
- 同一 `created_at` 的多条记录以 `id` 作为稳定次序；翻页不得重复或漏项。

## 数据库

`events` 表列：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`type TEXT NOT NULL`、`payload TEXT NOT NULL`（JSON 文本）、`created_at TEXT NOT NULL`（ISO 8601 UTC 字符串，字典序与时间序一致）。

同目录 `src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。
