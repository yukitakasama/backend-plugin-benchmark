# 任务种子仓库：订单与库存服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）、`RESERVATION_TTL_MS`（预留有效期，默认 900000）。
- 启动时调用 `migrate` 建表；`GET /healthz` 返回 `200 {"status":"ok"}`。
- `npm run sweep:expired` 运行过期预留清理 worker：默认循环执行，间隔 `SWEEP_INTERVAL_MS`（默认 5000 毫秒）；传 `-- --once` 时只清理一轮后退出（退出码 0）。对应入口 `src/sweep.ts`。
- `npm run reconcile -- --fix` 运行对账脚本 `scripts/reconcile-stock.ts`（基线是未实现骨架）。

## 现有路由

- `GET /healthz`：健康检查。
- `POST /api/orders`：遗留订单创建，body `{userId, productId, quantity}`。基线实现直接读库存再写库，未做事务、并发防护与幂等；保留其可用性。
- 其他路径返回 `404 {"code":"NOT_FOUND","message":"Not found"}`。

题目要求新增的抢购接口、支付接口、清理与对账契约见 `prompt.md`。

## 数据库（基线表结构）

SQLite 已开启 WAL 与 `busy_timeout`。时间列使用 ISO 8601 UTC 字符串。

- `products`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`name TEXT NOT NULL`、`initial_stock INTEGER NOT NULL`、`available_stock INTEGER NOT NULL`、`price_cents INTEGER NOT NULL DEFAULT 0`、`created_at TEXT NOT NULL`。
- `orders`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`user_id TEXT NOT NULL`、`product_id INTEGER NOT NULL`、`quantity INTEGER NOT NULL DEFAULT 1`、`status TEXT NOT NULL`（CHECK 为 `pending_payment` / `paid` / `cancelled` / `expired`）、`idempotency_key TEXT`、`created_at TEXT NOT NULL`、`expires_at TEXT`、`version INTEGER NOT NULL DEFAULT 0`、`paid_at TEXT`。
- `stock_ledger`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`order_id INTEGER`、`product_id INTEGER NOT NULL`、`delta INTEGER NOT NULL`、`reason TEXT NOT NULL`、`created_at TEXT NOT NULL`。库存流水原因：`reserve`（下单扣减）、`release`（过期/取消回补）、`reconcile`（对账修正）。
- `idempotency_keys`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`key TEXT NOT NULL`、`user_id TEXT NOT NULL`、`product_id INTEGER NOT NULL`、`request_hash TEXT NOT NULL`、`order_id INTEGER NOT NULL`、`created_at TEXT NOT NULL`。
- `audit_log`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`action TEXT NOT NULL`、`order_id INTEGER`、`product_id INTEGER`、`user_id TEXT`、`details TEXT`、`created_at TEXT NOT NULL`。订单动作：`order_created`、`order_paid`、`order_expired`；对账动作：`stock_reconciled`。

基线未给幂等键、活跃订单一席一名额或库存流水加唯一约束；可按需新增索引或唯一约束兜底。

## 模块、导出与脚本

- `src/db.ts`：导出 `openDb(dbPath?)` 与 `migrate(db)`；保持签名与对 `DB_PATH` 的支持。
- `src/orders.ts`：导出 `createOrder(db, input)` 与 `getOrder(db, id)`；保留遗留订单行为。
- `src/sweep.ts`：导出 `sweepExpiredOrders(db, now = Date.now())`，返回本轮过期的订单数；也是 `npm run sweep:expired` 的 CLI 入口。
- `scripts/reconcile-stock.ts`：对账 CLI，支持 `--fix`。
