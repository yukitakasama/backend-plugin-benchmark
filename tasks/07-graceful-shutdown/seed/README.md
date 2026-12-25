# 种子仓库：服务优雅关闭

Node.js 24 + TypeScript（直接运行，无编译步骤）HTTP 服务，使用内置 `node:sqlite`，无外部运行时依赖。

## 运行方式

- 启动服务：`npm start`（等价于 `node src/server.ts`）或 `npm run dev`
- 类型检查：`npm run typecheck`
- 基线没有注册信号处理，SIGTERM/SIGINT 使用 Node 默认行为（进程立即结束）。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `3000` | 监听端口 |
| `DATA_DIR` | `./data` | 数据目录 |
| `DB_PATH` | `<DATA_DIR>/app.sqlite` | SQLite 数据库路径 |
| `SHUTDOWN_TIMEOUT_MS` | `5000` | 优雅关闭时等待在途请求的最长毫秒数（题目要求使用） |

## 现有路由

| 路由 | 行为 |
| --- | --- |
| `GET /healthz` | 200 `{"status":"ok"}`，用于就绪探测 |
| `GET /api/events` | 200 `{"events":[...]}`，返回最近 100 条 events 记录 |
| `GET /api/slow?ms=1000` | 等待 `ms` 毫秒（0–60000）后向 `events` 插入一条 `type='slow'` 记录，返回 200 `{"ok":true,"ms":...,"id":...}`；用于模拟在途慢请求 |
| 其他 | 404 `{"code":"NOT_FOUND","message":"Not found"}` |

## 现有表结构

- `events(id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`
- `heartbeats(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')))`

服务启动时每 200ms 向 `heartbeats` 写入一条记录。

## 现有清理回调

`src/server.ts` 中的 `cleanup()` 会停止心跳定时器并关闭数据库连接。优雅退出必须通过现有 `cleanup()` 完成清理恰好一次；请保留 `GET /healthz`、`GET /api/slow`、`GET /api/events` 和上述表结构。

## 优雅退出契约

- 收到 SIGTERM 或 SIGINT 后进入 draining；服务保持监听并接收新请求，新请求返回 503、响应体仅为 `{"code":"SHUTTING_DOWN"}` 且带 `Connection: close`。空闲 keep-alive 连接应被关闭。
- 在途请求继续完成；全部完成后调用 `cleanup()` 恰好一次，并以退出码 0 正常退出。
- 超过 `SHUTDOWN_TIMEOUT_MS` 后强制断开在途请求（使请求失败），不得再完成其后续业务写入（如 `/api/slow` 的 events 插入）；调用 `cleanup()` 恰好一次，并以退出码 1 正常退出。
- draining 期间再次收到信号立即强制结束在途请求并退出（退出码 1），仍恰好执行一次 `cleanup()`。
- 退出路径不要额外手动 `db.close()` 或重复执行清理；数据库连接应恰好关闭一次。
