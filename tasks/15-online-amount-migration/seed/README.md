# 订单金额服务基线（任务 15）

Node.js 24 + TypeScript 直接运行（无编译步骤），数据库使用内置 `node:sqlite`。

## 运行

```bash
npm start          # node src/server.ts
npm run dev        # node --watch src/server.ts
npm run typecheck  # tsc --noEmit
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 监听端口 |
| `HOST` | `127.0.0.1` | HTTP 监听地址 |
| `DB_PATH` | `./data/orders.sqlite` | SQLite 文件路径（目录自动创建；WAL + busy_timeout=5000） |

## 现有表结构

```sql
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'pending',
  amount REAL NOT NULL,      -- 金额，单位：元（浮点）
  created_at TEXT NOT NULL
)
```

## 现有 HTTP API

| 方法与路径 | 说明 |
| --- | --- |
| `GET /healthz` | 返回 `{"ok":true}` |
| `GET /api/orders` | 返回 `{"orders":[...]}`（按 id 升序） |
| `POST /api/orders` | 请求体 `{amount}`（元，有限非负数），创建 pending 订单，返回 201 |
| `GET /api/orders/:id` | 返回订单对象；不存在返回 404 `{"code":"NOT_FOUND"}` |

订单对象字段：`id`、`status`、`amount`（单位：元）、`createdAt`（ISO 字符串）。
`amount` 是现有 API 的金额字段与单位语义，改造后必须继续保留。

## 旧代码写入方式

旧代码（其他服务/脚本）会直接对数据库执行例如：

```sql
INSERT INTO orders (status, amount, created_at) VALUES ('pending', 12.34, '2025-01-01T00:00:00.000Z');
UPDATE orders SET amount = amount * 2 WHERE status = 'pending';
```

这些只写 `amount` 的 SQL 在迁移各阶段都必须继续可用，并且写入后金额相关列保持一致。
