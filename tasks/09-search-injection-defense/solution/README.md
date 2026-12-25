# 参考解：动态筛选搜索与 SQL 注入防护

- `overlay/src/server.ts`：所有查询值用 `?` 绑定参数；`q` 对 `\`、`%`、`_` 做转义并使用 `LIKE ? ESCAPE '\'`，使元字符按字面量匹配；`sort` 通过 `SORT_SQL` 白名单映射为固定 SQL 片段，原始输入永不进入 SQL。
- 参数校验：`q` ≤100 字符、`minPrice`/`maxPrice` 为非负安全整数且 `minPrice <= maxPrice`、`page` ≥1、`pageSize` 1–100、`sort` 白名单，全部非法输入返回 400 JSON。
- 返回 `{items, total, page, pageSize}`，字典序为 SQLite 默认 `BINARY`，相同排序值用 `id ASC` 次级排序。
