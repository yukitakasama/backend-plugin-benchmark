# 参考解：ETag 与条件 GET 缓存

- `overlay/src/server.ts`：GET/HEAD 基于返回的完整商品 JSON（含 `id`、`name`、`priceCents`、`visibility`）加数据库 `version` 计算强 ETag（SHA-256 十六进制，带引号），响应体仍只含原商品字段；资源内容或版本变化后 ETag 立即变化，不同资源也不会共享 ETag。
- `If-None-Match` 解析支持逗号分隔多值、通配符 `*`、`W/` 弱比较（去掉弱前缀后比较不透明标签）与前后空白；命中返回 304、无 body、带 ETag。
- `Cache-Control`：`public` 商品为 `public, max-age=60`；`private` 商品为 `private, no-store`。
- 错误响应统一走不带 ETag 的 `sendJson`；只有 GET/HEAD 读取路径会处理 `If-None-Match`，PUT/其他方法不受条件头影响；HEAD 响应保持无 body。
