# 可观测性基线服务（任务 14）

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
| `DB_PATH` | `./data/observability.sqlite` | SQLite 文件路径（目录会自动创建） |
| `UPSTREAM_URL` | `http://127.0.0.1:4001/quote` | `GET /api/upstream` 调用的出站 URL |
| `LOG_SAMPLE_RATE` | `1` | 访问日志采样率，0–1；基线尚未使用 |

启动后打印一行 listening 日志。数据表 `orders`（`src/db.ts` 自动创建）：

```sql
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'pending',
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  created_at TEXT NOT NULL
)
```

## 路由

| 方法与路径 | 说明 |
| --- | --- |
| `GET /healthz` | 返回 `{"ok":true}` |
| `GET /api/orders` | 列出订单，返回 `{"orders":[...]}` |
| `POST /api/orders` | 请求体 JSON `{amountCents, currency}`，创建订单，返回 201 订单对象；请求体会被读取但只使用这两个字段 |
| `GET /api/orders/:id` | 读取订单（使用内存缓存，缓存未命中时在 `setTimeout` 回调中查库），不存在返回 404 `{"code":"NOT_FOUND"}` |
| `GET /api/upstream` | 向 `UPSTREAM_URL` 发起一次出站 GET，返回 `{"ok":true,"status":<上游状态码>}`；上游不可达返回 500 统一错误 |
| `GET /api/boom` | 故意抛出异常，走统一 500 错误处理（`INTERNAL_ERROR`） |
| `GET /metrics` | 基线返回 404（待实现 Prometheus 文本） |

订单对象字段：`id`、`status`、`amountCents`、`currency`、`createdAt`。

## 代码结构与现有日志点

- `src/logger.ts`：现有日志入口 `logInfo(msg, fields)`、`logError(msg, fields)`，基线输出普通文本。
- `src/db.ts`：打开 SQLite（WAL + busy_timeout）并建表。
- `src/orders.ts`：订单查询/写入；`selectOrderById` 在 `setTimeout` 回调中查库并记录 `db.query`。
- `src/cache.ts`：订单内存缓存（TTL 5s）；缓存未命中查库后，在 `setTimeout` 回调里写缓存并记录 `cache.refresh`。
- `src/upstream.ts`：出站 HTTP GET，记录 `http.client`。
- `src/server.ts`：HTTP 路由、访问日志 `http.request`、错误日志 `request.error`。

日志 `msg` 约定（改造成结构化日志后应保留这些消息名与上下文字段）：

- `http.request`：访问日志，含 `method`、`route`、`status`、`durationMs`。
- `db.query`：数据库查询，含 `operation`、`table`、`durationMs`（按 id 查询时含 `orderId`）。
- `cache.refresh`：缓存刷新回调日志，含 `orderId`。
- `http.client`：出站请求日志，含 `method`、`host`、`status`、`durationMs`。
- `request.error`：错误日志（`level` 为 `error`），含 `message`、`route`。

基线访问日志会记录完整 URL、Authorization/Cookie 头和 POST 请求体；这些内容属于不应进入日志的敏感数据，实现新日志时需要去除或脱敏。
