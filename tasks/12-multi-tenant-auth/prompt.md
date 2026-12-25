# 12 · 多租户认证、授权与数据隔离

你在种子仓库中工作，环境为 Node.js 24 + TypeScript（直接运行，无编译步骤）和内置 SQLite。工作区包含基线代码与基础表结构；先阅读仓库中的 README、package.json 和源码。除非题目另有说明，保持现有未涉及的路由、导出和表结构兼容；只新增或修改题目要求的行为。完成后可运行 `npm run typecheck` 检查类型。

## 题目

- 将种子仓库的用户/发票模块多租户化：tenant、user（属于唯一 tenant，角色 owner/admin/member）、invoice（属于 tenant 与 user）。用迁移创建/调整带 `tenant_id` 的表、外键和索引；原有单租户数据归入默认租户，迁移可重复运行。
- `POST /api/auth/login`（email + password）签发 15 分钟 access token 和可轮换 refresh token；refresh token 用安全随机串或等价方案，数据库只存哈希。
- `POST /api/auth/refresh` 轮换 refresh：旧 token 立即失效；同一 refresh 并发提交最多一个成功，其余 401。`POST /api/auth/logout` 撤销当前 refresh。检测到已轮换或已撤销 refresh 被再次使用时，撤销该用户整个 token 家族并返回 401。
- 密码使用加盐慢哈希；密码明文、token 明文、Authorization 等不得出现在响应、日志或审计中。登录失败不区分「邮箱不存在」与「密码错误」。
- 认证中间件校验 access token 的签名、过期和用户存在；数据接口：
- `GET /api/invoices` 分页：member 仅看到自己的发票，admin/owner 看到本租户全部。
- `GET/PATCH/DELETE /api/invoices/:id`：跨租户访问一律 404（不泄露存在性）；member 修改/删除他人发票返回 403；admin/owner 可操作本租户全部。
- `POST /api/invoices` 的 tenant/user 归属由登录身份决定，忽略 body 中的 `tenantId`/`userId`；不得通过查询参数切换租户。
- 数据访问层强制带 tenant 条件（不能先查全表再内存过滤）。记录审计：登录失败、refresh 重用、跨租户访问被拒；审计不包含密码/token。

## 接口与数据契约

以下名称与行为是测试依赖的公开契约，详细基线说明见 `seed/README.md`。

### 数据表与迁移

- `tenants`：`id INTEGER PRIMARY KEY AUTOINCREMENT`、`name TEXT NOT NULL UNIQUE`、`created_at TEXT NOT NULL`。迁移必须保证存在 id=1、name=`default` 的默认租户。
- `users`：`id`、`tenant_id INTEGER NOT NULL REFERENCES tenants(id)`、`name`、`email`、`password_hash`、`role TEXT NOT NULL`（仅允许 `owner`/`admin`/`member`）、`created_at`。邮箱全局唯一且比较不区分大小写。
- `invoices`：`id`、`tenant_id INTEGER NOT NULL REFERENCES tenants(id)`、`user_id INTEGER NOT NULL REFERENCES users(id)`、`description`、`amount_cents`、`currency`、`status`、`created_at`、`updated_at`。
  - 各表保留种子基线的时间默认值：`created_at`、`updated_at` 为 `TEXT NOT NULL DEFAULT (datetime('now'))`（插入行时可省略时间列）。
- `audit_logs`：`id`、`tenant_id`、`actor_user_id`、`action`、`target_type`、`target_id`、`metadata`、`ip`、`created_at`；记录 `login_failed`、`refresh_reuse`、`cross_tenant_denied`。
- 迁移旧库时：旧 `users`/`invoices` 数据保留原 id；旧用户归入 tenant_id=1、角色 `owner`；旧发票 tenant_id=1；迁移重复运行不产生重复数据。需要外键以及含 `tenant_id` 的 users/invoices 索引。
- `refresh_tokens` 等 token 表由实现自定，但数据库只能保存 refresh token 哈希，不得保存明文。

### 认证

- `POST /api/auth/login` 请求体 `{email, password}`；成功 200 返回 `{accessToken, refreshToken, tokenType:"Bearer", expiresIn:900, user:{id,tenantId,role,email,name}}`。
- access token 为 HS256 JWT，使用环境变量 `JWT_SECRET`（未设置可用开发默认值）签名；claims 至少含 `sub`（用户 id）、`tenantId`、`role`、`iat`、`exp`，`exp - iat = 900`。认证按 `Authorization: Bearer <accessToken>` 校验签名、过期及用户存在，缺失或非法 token 返回 401 `{code:"UNAUTHORIZED",...}`。
- refresh token 为不透明安全随机串（至少 32 字符）；数据库只存其哈希。登录失败（邮箱不存在或密码错误）统一返回 401 `{code:"INVALID_CREDENTIALS",message:"Invalid email or password"}`，并记录 `login_failed` 审计。
- `POST /api/auth/refresh` 请求体 `{refreshToken}`；成功 200 返回与 login 相同结构的 token 对；旧 refresh 立即失效。无效/过期/已撤销/已轮换 token 返回 401 `{code:"INVALID_REFRESH_TOKEN",...}`。同一 refresh 并发提交最多一个 200，其余 401。已轮换或已撤销的 refresh 再次使用时，撤销该 family 全部 refresh token 并记录 `refresh_reuse` 审计。
- `POST /api/auth/logout` 需 Bearer access token，请求体 `{refreshToken}`；撤销该 refresh，成功 204。之后用该 refresh 刷新返回 401。
- 密码用加盐慢哈希保存；保留 `src/password.ts` 的 `hashPassword`/`verifyPassword` 导出。

### 发票接口

- 所有发票接口需要 Bearer access token。发票 JSON 字段：`id`、`tenantId`、`userId`、`description`、`amountCents`、`currency`、`status`、`createdAt`、`updatedAt`。
 - `GET /api/invoices?page=&limit=`：返回 `{items,page,limit,total}`，默认 `page=1`、`limit=20`（上限 100）；`page`/`limit` 为非正整数或非法时回落默认值，`limit` 超过 100 按 100 截断。member 只返回自己的发票；admin/owner 返回本租户全部。查询参数中的 `tenantId`/`userId` 等不得切换租户或归属。
- `POST /api/invoices`：请求体 `{description, amountCents, currency?, status?}`；`tenantId`/`userId` 由登录身份决定并忽略 body/query 中的 `tenantId`、`tenant_id`、`userId`、`user_id`。成功 201 返回发票并带 `Location`。`description` 去空白后 1-200 字符；`amountCents` 非负整数；`currency` 三位字母（默认 USD，存大写）；`status` 为 `open`/`paid`/`void`（默认 `open`）。非法输入 400 `{code:"VALIDATION_ERROR",...}`。
 - `GET/PATCH/DELETE /api/invoices/:id`：member 只能访问/修改/删除自己的发票；同租户他人的发票返回 403 `{code:"FORBIDDEN",...}`。admin/owner 可操作本租户全部。若发票属于其他租户（无论角色）一律 404，并记录 `cross_tenant_denied` 审计（`target_type='invoice'`、`target_id` 为被访问发票的 id，数字或字符串形式均可）；同租户不存在也返回 404。PATCH 支持部分字段，成功 200；DELETE 成功 204。
- 发票相关的 SELECT/UPDATE/DELETE 查询必须在 SQL 中带 `tenant_id` 条件，不能先查全表再内存过滤。

### 其他

- 响应、服务日志与审计中不得出现密码明文、access/refresh token 明文（登录/刷新响应返回给客户端的 token 除外）；日志中同样不得出现 `Authorization` 字样或其头值。
- `src/db.ts` 的 `openDb`/`migrate` 与 `src/password.ts` 的 `hashPassword`/`verifyPassword` 导出必须保持可用。
