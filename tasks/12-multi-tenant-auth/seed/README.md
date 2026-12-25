# 任务种子仓库：多租户用户与发票服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。实现认证后读取 `JWT_SECRET`。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。

## 基线表结构

- `users`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`name TEXT NOT NULL`、`email TEXT NOT NULL UNIQUE`、`password_hash TEXT NOT NULL`、`created_at TEXT NOT NULL`。
- `invoices`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`user_id INTEGER NOT NULL`、`description TEXT NOT NULL`、`amount_cents INTEGER NOT NULL`、`currency TEXT NOT NULL DEFAULT 'USD'`、`status TEXT NOT NULL DEFAULT 'open'`、`created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`。

## 基线路由

基线是单租户、未认证实现：

- `GET /api/invoices`：返回全部发票 `{items,total}`。
- `POST /api/invoices`：请求体需含 `userId`（基线用它决定归属）、`description`、`amountCents`，可选 `currency`、`status`；成功 201 返回发票。
- `GET/PATCH/DELETE /api/invoices/:id`：按 id 读取/修改/删除；删除返回 204。
- 发票 JSON 字段：`id`、`userId`、`description`、`amountCents`、`currency`、`status`、`createdAt`、`updatedAt`。

## 必须保持的导出

- `src/db.ts`：`openDb(dbPath?)` 与 `migrate(db)`；保持签名和对 `DB_PATH` 的支持。`migrate` 需要可重复运行。
- `src/password.ts`：`hashPassword(password): Promise<string>` 与 `verifyPassword(password, stored): Promise<boolean>`。这两个导出会用于创建测试用户和验证登录，请保留。
- `src/server.ts`：保持 `GET /healthz` 和现有发票路由路径/方法。

## 任务接口约定

实现所需的数据表、路由、token 与审计契约见 `prompt.md` 的「接口与数据契约」一节；测试只依赖那些公开名称与行为，不依赖内部函数组织。
