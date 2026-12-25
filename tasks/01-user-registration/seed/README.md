# 任务种子仓库：用户服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。

## 现有路由

- `POST /api/users`：创建用户，基线实现未做校验、未哈希密码，并把内部字段一并返回。
- `GET /api/_boom`：故意抛出未捕获异常的路由，仅用于验证统一错误处理，请保留。
- `GET /healthz`：健康检查。

## 数据库

`users` 表列：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`name TEXT NOT NULL`、`email TEXT NOT NULL`、`password_hash TEXT NOT NULL`、`created_at TEXT NOT NULL`。

同目录 `src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。