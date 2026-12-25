# 09 · 动态筛选搜索与 SQL 注入防护

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 实现 `GET /api/search` 商品搜索，参数：`q` 可选（最长 100 字符，对 `name` 做不区分大小写的子串匹配）；`category` 可选（精确匹配）；`minPrice`/`maxPrice` 可选（非负整数，单位分）；`page` 默认 1；`pageSize` 默认 20、范围 1–100；`sort` 仅允许 `price_asc`、`price_desc`、`name_asc`、`name_desc`，默认 `name_asc`。
- 返回 `{items, total, page, pageSize}`；相同排序值以 `id ASC` 为次级排序。
- 参数校验：`minPrice > maxPrice`、负价格、非法分页、非法 `sort`、`q` 超长或类型错误一律返回 400，不得 500。
- 所有 SQL 值参数化；`sort` 只能映射到白名单，禁止拼接原始输入。`q` 中的 `%`、`_` 和反斜杠必须按字面量匹配，使用显式 ESCAPE 字符。
- 注入字符串不得造成 SQL 报错，也不得返回超出筛选条件的数据。
