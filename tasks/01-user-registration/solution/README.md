# 参考解：用户注册校验与统一错误响应

- `overlay/src/password.ts`：异步 `scrypt`（N=16384, r=8, p=1），每用户随机 16 字节盐，存储 `scrypt$N$r$p$salt$hash`。
- `overlay/src/validation.ts`：校验 name（trim 后 1–50）、email（格式、≤254、转小写）、password（8–72、至少一个字母和一个数字）。
- `overlay/src/db.ts`：新增 `email COLLATE NOCASE` 唯一索引，由数据库兜底并发重复邮箱。
- `overlay/src/server.ts`：Content-Type/JSON/字段校验、统一错误响应、`scrypt` 异步哈希、处理唯一约束冲突返回 409、顶层 catch 返回 500 且不泄露堆栈。