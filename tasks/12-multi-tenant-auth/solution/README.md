# 参考实现说明

- `src/db.ts`：`migrate` 在一个事务中创建 `tenants`、`users`、`invoices`、`refresh_tokens`、`audit_logs`；检测旧表是否缺少 `tenant_id`，通过重命名旧表、建新表、搬运旧行（归入 id=1 的 `default` 租户，旧用户角色为 `owner`）并删除旧表，最后创建外键、大小写不敏感邮箱唯一索引以及 tenant/email/refresh/audit 索引。重复调用保持幂等。
- `src/password.ts`：使用随机盐 + scrypt（N=16384, r=8, p=1）保存慢哈希，格式 `scrypt$N$r$p$salt$hash`；校验使用 `timingSafeEqual`。
- `src/server.ts`：
  - access token 为 HS256 JWT（`JWT_SECRET`），claims 含 `sub/tenantId/role/iat/exp`，有效期 900 秒；认证中间件校验签名、过期，并按 `sub` 回库确认用户存在，使用数据库中的租户/角色。
  - refresh token 为 32 字节随机串，库中只存 SHA-256；登录新建 family，刷新在 `BEGIN IMMEDIATE` 事务中原子轮换旧行并插入新行；再次使用已轮换或已撤销 token 时撤销整个 family 并审计 `refresh_reuse`。
  - 发票查询/更新/删除 SQL 均带 `tenant_id` 条件；member 额外按 `user_id` 过滤列表，按 id 访问同租户他人发票返回 403；跨租户访问通过带 tenant 条件的探测识别并写 `cross_tenant_denied` 审计后返回 404。
  - 创建发票只使用登录身份设置 tenant/user，忽略 body/query 中的归属字段；登录失败统一返回 401 并写 `login_failed` 审计，不记录密码/token。
