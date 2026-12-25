# 参考解：事件列表游标分页

- 新增 `src/cursor.ts`：cursor 为 `base64url(JSON{"c":created_at,"i":id}).HMAC-SHA256`，解码时校验格式、签名（timingSafeEqual）和字段类型，失败返回 `null`；不透明字符串不暴露给客户端解析。
- `src/server.ts` 的 `GET /api/events`：`limit` 缺省为 20，存在时必须匹配 `^[0-9]+$` 且为 1–100 的整数，否则返回 400 `INVALID_LIMIT`；`cursor` 存在时先验签解码，否则 400 `INVALID_CURSOR`。
- 查询使用参数绑定的键集分页：`WHERE (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`，多取一条（`limit + 1`）判断是否还有下一页；仅当存在更多数据时由最后返回项生成 `nextCursor`，否则为 `null`。
- 保留事件对象原有字段和路由，仅在上层响应新增 `nextCursor`。合法 cursor 不依赖记录仍存在，空结果返回 `{items:[],nextCursor:null}`。