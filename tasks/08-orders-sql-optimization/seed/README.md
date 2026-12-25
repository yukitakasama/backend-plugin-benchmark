# 任务种子仓库：订单查询服务

环境：Node.js 24，直接运行 TypeScript（无编译步骤），SQLite 使用内置 `node:sqlite`。

## 运行

- `npm start` 启动 HTTP 服务；`npm run dev` 同启动；`npm run typecheck` 做类型检查。
- 环境变量：`PORT`（默认 3000）、`HOST`（默认 127.0.0.1）、`DB_PATH`（默认 `./data/app.sqlite`）。
- 启动时调用 `migrate` 建表并开启 WAL / busy_timeout；`GET /healthz` 返回 `200 {"status":"ok"}`。
- `npm run seed:orders -- --customers=100000 --orders=100000 --itemsPerOrder=3` 会清空三张表并写入一份确定性基准数据（默认值即 10 万客户 / 10 万订单 / 30 万订单项），用于本地复现性能问题。时间戳从 `2026-01-01T00:00:00.000Z` 起每单间隔 1 秒，状态按 `pending, paid, cancelled` 轮转，每 100 单有一单 `customer_id IS NULL`。

## 现有路由

- `GET /api/orders?status=&from=&to=&page=&pageSize=`
  - `status`：可选，精确匹配；缺失或空字符串表示不过滤。
  - `from` / `to`：可选，ISO8601 UTC（以 `Z` 结尾，可带小数秒），按 `created_at` 落在 `[from, to)` 过滤；非法时间返回 400 `INVALID_FILTER`。
  - `page` 从 1 开始（默认 1），`pageSize` 默认 20、范围 1–100；非整数、越界返回 400 `INVALID_PAGINATION`。空字符串视为未提供。
  - 结果按 `(created_at DESC, id DESC)` 稳定排序。
  - 响应结构（保持字段兼容）：
    ```json
    {
      "items": [
        {
          "id": 1,
          "customerId": 2,
          "customerName": "Alice",
          "status": "paid",
          "totalCents": 1234,
          "createdAt": "2026-01-01T00:00:00.000Z",
          "itemCount": 3
        }
      ],
      "total": 123,
      "page": 1,
      "pageSize": 20
    }
    ```
    `customerId` 可为 `null`（无客户），此时 `customerName` 为 `null`；无订单项时 `itemCount` 为 `0`；多订单项不得重复计数。
  - 基线实现先分页查询订单，再逐单查询客户名和订单项数量（N+1），且除主键外没有辅助索引。
- `GET /healthz`：健康检查。
- 其余路径返回 404 JSON；未捕获异常返回 500 JSON。

## 数据库

- `customers`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`name TEXT NOT NULL`、`email TEXT`、`created_at TEXT NOT NULL DEFAULT (datetime('now'))`。
- `orders`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`customer_id INTEGER NULL`、`status TEXT NOT NULL`、`total_cents INTEGER NOT NULL`、`created_at TEXT NOT NULL`（ISO8601 UTC 文本）。
- `order_items`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`order_id INTEGER NOT NULL`、`product_id INTEGER NOT NULL`、`quantity INTEGER NOT NULL`、`unit_price_cents INTEGER NOT NULL`。

`src/db.ts` 导出 `openDb(dbPath?)` 与 `migrate(db)`；保持其签名和对 `DB_PATH` 的支持。迁移可以新增索引。测试或脚本可能通过 `DB_PATH` 直接打开数据库读写上述表，因此表名和列名必须保持兼容。

## 测试用入口

- 测试以 `node src/server.ts` 启动服务，并通过 `PORT` / `HOST` / `DB_PATH` 指定端口与临时数据库。
- 测试会直接向 `customers` / `orders` / `order_items` 写入数据后请求 `GET /api/orders`，因此服务每次启动都必须能读取出迁移后的最新索引与表结构。