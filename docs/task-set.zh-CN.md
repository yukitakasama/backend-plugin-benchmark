# 后端插件评测题集（20 题）

> 用途：在相同模型、相同基线仓库和相同运行参数下，测试不同上下文/记忆类插件的完成质量与花费。只出题，不含任何对比结果。

## 通用约定

- 难度与分值：简单 10 题、中等 5 题、困难 5 题。建议计分：简单 1 分、中等 2 分、困难 4 分，满分 40 分；同时分别统计三个难度的通过数。
- 技术栈：除非题目另有说明，统一为 Node.js 24+ / TypeScript（直接运行，无编译步骤），HTTP 使用 Node 内置 `node:http`，数据库使用内置 SQLite（`node:sqlite`，开启 WAL 和 busy_timeout）；不接外部网络服务，不引入种子仓库之外的重量级依赖。
- 公平性：所有插件使用同一份种子仓库的同一 commit、同一模型与推理参数、同一超时与最大轮数、同一插件配置。每题从干净仓库副本和独立数据库开始，并且只在该题开启一次新会话；不同插件之间不共享压缩状态、缓存或数据库。
- 给模型的题干：题面中的「题目」段可直接发给被测代理；【验收】段是隐藏测试口径，不提供给被测模型。不要人工替被测代理改代码或追加解法提示；如分多轮追问，所有插件必须使用完全相同的追加文本和时机。
- 一次只在一道题上评一个插件；不要在同一会话里连续做多题后按题比较。
- 建议记录：通过题数（分难度）、总 token、总费用、总轮数、工具调用次数、墙钟耗时、隐藏测试失败项、插件压缩/清理次数及压缩前后 token。主指标建议用「全部隐藏测试通过」，辅助指标用「总费用 / 通过题数」和「各难度通过率」，避免只看省了多少 token 而忽略正确性。
- 种子仓库：每道题在 `tasks/<id>/seed/` 中提供各自可运行的后端基线项目（运行方式、环境变量、现有路由/导出/表结构见该题 seed 的 README）。题目中的「现有服务 / 种子仓库」指本题 seed；若某题依赖的接口或表在基线中不存在，按题干契约补齐；不要预置解答逻辑。
- 部分通过不计为通过：只有该题的全部隐藏测试通过才记 1 题通过。运行环境、数据集和压测脚本在所有插件之间保持一致。

---

## 一、简单题（10 题）

### 01 · 用户注册校验与统一错误响应（简单）

**题目**

- 现有服务已有 `POST /api/users`。为它补齐输入校验、统一错误响应和并发安全：
- 请求必须是 JSON：`Content-Type` 非 `application/json` 返回 415 `UNSUPPORTED_MEDIA_TYPE`；JSON 解析失败返回 400 `INVALID_JSON`。
- 字段：`name`（去首尾空白后 1–50 字符且非空）、`email`（合法邮箱格式、最多 254 字符，存储时转小写）、`password`（8–72 字符，至少各含一个字母和一个数字）。校验失败返回 400，响应体统一为 `{"code":"VALIDATION_ERROR","message":"...","details":[{"field":"email","reason":"..."}]}`。
- 邮箱全局唯一且比较时不区分大小写；重复返回 409 `EMAIL_TAKEN`。并发注册同一邮箱时最多一个成功。
- 成功返回 201、响应头 `Location: /api/users/<id>`，响应体只有 `{"id":...,"name":...,"email":...}`；绝不返回密码或哈希。密码使用加盐慢哈希存储。
- 未捕获异常统一返回 500 `{"code":"INTERNAL_ERROR","message":"Internal server error"}`，不泄露堆栈；异常不能让进程挂起或让响应悬挂。

**验收（隐藏测试）**

覆盖合法注册、各字段缺失/空白/边界长度/弱密码/非法邮箱、非法 JSON 与错误 Content-Type、大小写重复邮箱、并发重复邮箱、响应头与响应字段、密码与哈希不出现在响应和日志、抛异常时稳定返回 500。现有正常注册路径不得回退。

---

### 02 · 事件列表游标分页（简单）

**题目**

- 为 `GET /api/events` 增加稳定分页，按 `(created_at DESC, id DESC)` 排序，响应 `{items, nextCursor}`。
- `limit` 必须是 1–100 的整数，默认 20，非法返回 400 `INVALID_LIMIT`。
- `cursor` 是不透明字符串；下一页从上一页最后一项之后继续，不得重复或漏项；同一 `created_at` 的多条记录必须靠 `id` 稳定排序。
- 没有更多数据时 `nextCursor` 为 `null`；cursor 格式非法或被篡改返回 400 `INVALID_CURSOR`；合法但位于末尾之后的 cursor 返回空列表和 `null`。
- 不改坏原有响应字段（仅新增 `nextCursor`），不得把未校验的 cursor 直接拼进 SQL。

**验收（隐藏测试）**

构造同毫秒/同秒的大量事件，分别用每页 1、5、100 条翻完并和全量排序逐项比对，确认无重无漏；覆盖 limit 边界、默认值、非法 limit、非法/篡改 cursor、末尾 cursor、空表、最新一页的 `nextCursor` 为 null。

---

### 03 · 请求日志与敏感字段脱敏（简单）

**题目**

- 为 HTTP 服务实现请求日志中间件：每个请求生成或沿用合法的 `X-Request-Id`（无则生成 UUID），并在响应头回传；该请求的所有日志（含错误日志）带同一 requestId、method、path、status、durationMs 和时间戳。
- 日志输出为单行 JSON；query 参数和 JSON body 中键名（不区分大小写、递归嵌套）属于 `password`、`token`、`accessToken`、`refreshToken`、`authorization`、`cookie`、`secret`、`apiKey` 的值替换为 `***`，保留其他字段。
- `Authorization`、`Cookie` 请求头不得出现在日志里；禁止记录原始请求体和响应体；错误日志也不能带出敏感值。
- 异步并发下 requestId 不得串到别的请求；日志写入失败不能导致请求失败。

**验收（隐藏测试）**

通过捕获 stdout/注入日志器验证：单个请求的 requestId 在访问/错误日志间一致；嵌套对象、数组内对象、大小写混合键名均被脱敏；敏感请求头不回显；普通字段保留；100 个不同路径的并发请求，requestId 与路径一一对应；异常路径日志不泄露敏感值或原始 body。

---

### 04 · 按 IP 固定窗口限流（简单）

**题目**

- 实现可复用的限流中间件并应用到公开 API：默认每 IP 每 60 秒最多 60 个请求（固定窗口）；窗口从该 IP 第一个请求起算，到点重置。窗口大小和上限可通过配置/环境变量覆盖，便于测试。
- 每个响应带 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`（窗口重置的 Unix 秒级时间戳）。
- 超限返回 429 `{"code":"RATE_LIMITED","message":"..."}`，带 `Retry-After`（秒，向上取整，至少 1）；被拒绝的请求不消耗额度。
- IP 识别：默认取 socket 地址；仅当 `TRUST_PROXY=1` 时信任 `X-Forwarded-For` 最左第一个合法 IP；头不存在或非法时回退到 socket 地址。
- 并发请求下不得超发；不同 IP 互不影响；需要清理过期 IP 记录，避免内存无限增长。

**验收（隐藏测试）**

用短窗口配置验证：并发请求刚好只通过 limit 个；剩余额度、Reset、Retry-After 正确；被拒请求不消耗下一窗口额度；不同 IP 隔离；`TRUST_PROXY=0` 时忽略伪造的 X-Forwarded-For，`TRUST_PROXY=1` 时按最左合法 IP 计算，非法头回退 socket；窗口过期后重置；并发下计数准确；大量不同 IP 后过期记录可被清理。

---

### 05 · 附件上传安全校验与去重（简单）

**题目**

- 实现 `POST /api/attachments`，接收 multipart 单文件上传。
- 仅接受 PNG、JPEG、PDF，类型必须按文件头魔数判断，不信任文件名扩展名和客户端 Content-Type。缺文件/空文件返回 400；不支持的魔数返回 415 `UNSUPPORTED_TYPE`；超过 2MB 返回 413 `FILE_TOO_LARGE`；一次上传多个文件返回 400 `SINGLE_FILE_ONLY`。
- 边读边校验，超限立即中止，不得把超限请求完整缓存在内存或磁盘临时文件。
- 成功返回 201 和 `{"sha256":...,"size":...,"contentType":...}`；文件按内容 sha256 去重存放到数据目录 `uploads/`（相同内容只存一份）；存储路径不得由上传文件名决定。
- 失败请求和客户端断开的请求必须清理临时文件；响应返回的摘要与落盘文件一致；相同内容并发上传不得损坏文件。

**验收（隐藏测试）**

覆盖真实魔数+伪造扩展名、截断文件头、空文件、虚报 Content-Length 或分块传输超限、多文件、路径穿越文件名（如 `../../x`、绝对路径、含空字节）、并发同内容上传、写入失败清理。检查无临时文件残留、超限时内存未被大文件撑大、落盘路径由摘要决定且文件内容正确。

---

### 06 · 带超时与退避的 HTTP 客户端重试（简单）

**题目**

- 在 `src/http-client.ts` 实现并导出 `requestWithRetry(url, options?)`，返回 `Promise<{status:number, headers:Headers, body:string}>`。
- `options` 支持 `{timeoutMs=3000, maxAttempts=3, backoffBaseMs=200, backoffMaxMs=1000, signal?, fetchImpl?}`；默认使用内置 fetch。每次尝试（含读取完整响应体）单独计时。
- 只有网络错误、单次尝试超时、HTTP 5xx 和 429 才重试，其他 4xx 不重试；最终只有 2xx 才 resolve，其余情况 reject。
- 重试前等待带抖动的指数退避：第 n 次失败后等待随机数 `0` 到 `min(backoffBaseMs * 2^(n-1), backoffMaxMs)`；等待期间同样响应调用方的 AbortSignal。
- 拒绝时的错误对象必须带 `kind`（`timeout` | `network` | `http` | `aborted`）和 `status`（http 类）。调用方 abort 后立即停止，不能继续尝试或残留计时器/连接。
- 不新增依赖，并保证错误对象字段可读。

**验收（隐藏测试）**

本地 mock server 验证：500 后成功；持续 500 耗尽且尝试次数准确；400 只尝试一次并 reject 且 `status=400`；网络错误分类；响应体读取阶段超时、超时后连接被关闭；调用方 abort 在请求中、退避等待中都能及时结束；并发调用互不影响；进程无残留定时器，无未处理的 rejection。

---

### 07 · 服务优雅关闭（简单）

**题目**

- 为现有 HTTP 服务增加优雅退出：收到 SIGTERM 或 SIGINT 后进入 draining。
- 进入 draining 后不再执行新的业务逻辑：新请求返回 503 `{"code":"SHUTTING_DOWN"}` 且带 `Connection: close`；空闲 keep-alive 连接被关闭。
- 在途请求继续完成，最多等待 `SHUTDOWN_TIMEOUT_MS`（环境变量，默认 5000ms）。全部完成则执行清理回调并以退出码 0 退出；超时则强制结束在途请求，仍执行清理回调（且只执行一次）并以退出码 1 退出。
- 清理回调用于关闭数据库、停止定时器等；等待期间第二次收到信号则立即退出（退出码 1），清理回调仍恰好执行一次。

**验收（隐藏测试）**

集成测试：放一个慢请求（约 2 秒），发送 SIGTERM 后该请求正常完成、新请求得到 503、服务在短时间内退出 0、清理回调已验证（数据库不可再写/定时器不再触发）；设置短超时后验证按时退出 1；重复信号立即退出；无残留连接或进程；正常运行路径不受影响。

---

### 08 · 慢接口 SQL 优化与消除 N+1（简单）

**题目**

- 种子仓库中 `GET /api/orders?status=&from=&to=&page=&pageSize=` 返回订单列表，当前实现存在慢查询和 N+1（逐单查询客户名与商品数）。保持现有响应字段和结构兼容，优化该接口。
- 参数：`status` 可选精确筛选；`from`/`to` 可选 ISO8601 UTC，筛选 `created_at` 落在 `[from,to)` 的订单；`page` 从 1 开始，`pageSize` 默认 20、最大 100，非法分页返回 400。结果按 `(created_at DESC, id DESC)` 稳定排序。
- 每次请求执行的业务 SQL 次数必须为常数（≤2），不得在循环中查询；只查询当前页需要的订单行，不得把全部订单取回内存再分页。
- 为客户名、商品数等关联补齐数据库迁移索引；空客户（LEFT JOIN）、无商品订单、同一订单多商品时结果必须正确（商品数不能重复计数）。不得改变原响应中的订单字段。
- 在 10 万订单 + 10 万客户 + 30 万订单项的基准数据集上，本地端到端 p95 响应时间 ≤ 250ms。
- 新增 `docs/orders-query-plan.md`，记录优化前后 SQL、`EXPLAIN QUERY PLAN` 关键输出和使用的索引。

**验收（隐藏测试）**

- 与基准查询逐项比对：status 组合、时间边界、空结果、空客户、无商品/多商品订单、翻页到末尾，结果一致。
- 通过数据库 prepare/execute 计数验证每请求业务 SQL ≤ 2 条；返回行数受 pageSize 限制（可用 SQL 审计和内存观测确认未加载全表）。
- 所需索引存在，典型查询的 `EXPLAIN QUERY PLAN` 使用索引而非顶层全表扫描。
- 10 万/10 万/30 万基准数据上 p95 ≤ 250ms；非法分页返回 400；排序稳定，无跨页重复或漏项；原响应字段兼容。

---

### 09 · 动态筛选搜索与 SQL 注入防护（简单）

**题目**

- 实现 `GET /api/search` 商品搜索，参数：`q` 可选（最长 100 字符，对 `name` 做不区分大小写的子串匹配）；`category` 可选（精确匹配）；`minPrice`/`maxPrice` 可选（非负整数，单位分）；`page` 默认 1；`pageSize` 默认 20、范围 1–100；`sort` 仅允许 `price_asc`、`price_desc`、`name_asc`、`name_desc`，默认 `name_asc`。
- 返回 `{items, total, page, pageSize}`；相同排序值以 `id ASC` 为次级排序。
- 参数校验：`minPrice > maxPrice`、负价格、非法分页、非法 `sort`、`q` 超长或类型错误一律返回 400，不得 500。
- 所有 SQL 值参数化；`sort` 只能映射到白名单，禁止拼接原始输入。`q` 中的 `%`、`_` 和反斜杠必须按字面量匹配，使用显式 ESCAPE 字符。
- 注入字符串不得造成 SQL 报错，也不得返回超出筛选条件的数据。

**验收（隐藏测试）**

- `q` 的注入 payload（单引号闭合、UNION SELECT、注释符）无注入效果、不报 500；`%`、`_`、反斜杠按字面量匹配，能搜到真实包含这些字符的商品。
- `q + category + 价格区间` 组合筛选、各排序、稳定次序、分页与 `total` 正确；空结果返回空数组且 total=0。
- 所有非法参数返回 400；超长 q、缺参数、非法数值。
- 通过行为测试或静态检查确认 SQL 使用绑定参数，未把 q/sort 等用户输入拼进 SQL。

---

### 10 · ETag 与条件 GET 缓存（简单）

**题目**

- 为 `GET /api/products/:id` 实现条件缓存：成功响应带 ETag（基于完整资源内容或版本号，资源变化后必须变化）和 Cache-Control（公开商品 `public, max-age=60`；私有或需登录商品 `private, no-store`）。
- 正确处理 `If-None-Match`：多值逗号分隔、通配符 `*`、弱比较（`W/` 前缀）、前后空白。命中返回 304、无响应体、带 ETag；不匹配返回 200 和完整内容。
- 404/4xx/5xx 不返回可复用 ETag；仅 GET/HEAD 使用条件缓存；写操作更新资源后，后续 GET 的 ETag 必须立即变化；并发读写不得返回与内容不一致的 ETag。
- 不改变原商品 JSON 字段；若已有 HEAD 路由，保持无响应体。

**验收（隐藏测试）**

- 首次 GET 返回 200 和 ETag/Cache-Control；带匹配 ETag 返回 304 且 body 为空；弱 ETag、多值、通配符、不匹配均正确。
- 写入后 ETag 变化并与新内容摘要对应；404 无 ETag；私有商品 `no-store`；公开商品 `max-age=60`。
- HEAD（如存在）无 body；非法条件头不导致 500；并发读写下 ETag 与响应内容一致；不同资源的 ETag 不错误匹配。

---

### 11 · 持久化任务队列与失败重试（中等）

**题目**

- 基于 SQLite 实现持久化任务队列，支持多 worker 并发与崩溃恢复。导出 `enqueue(name, payload, options?)`、`registerHandler(name, handler)`、`startWorker(options)`、`getJob(id)`；提供 CLI `npm run queue:work`。
- 任务入队立即写库并返回 jobId。默认 `maxAttempts=5`、可见性超时/租约 30 秒、退避基数 200ms、退避上限 5 秒；这些值可通过 options/环境变量覆盖以便测试。
- 领取必须原子：同一未过期租约只能被一个 worker 获得；运行期间续租；成功后标记 succeeded。处理抛错按指数退避重试，达到最大次数进入 dead，保留 `lastError` 与 `attempts`。
- 投递语义为至少一次：worker 在执行中崩溃，租约过期后其他 worker 必须能重领；确认前崩溃允许重做，但正常并发下不得重复领取同一个未过期任务。测试处理器会用 jobId 幂等记录副作用。
- 优雅关闭：停止领取新任务，等待在途任务（有上限）；未确认的任务要安全释放租约以便恢复。
- `getJob` 返回 status、attempts、lastError、lockedBy、lockedUntil、runAt 等字段；领取/轮询 SQL 使用合适索引，空队列轮询不得持续全表扫描。
- 仅使用 SQLite，不引入外部消息服务。

**验收（隐藏测试）**

- 多 worker 处理大量任务：正常路径每个任务恰好成功处理一次，无并发重复领取；按 jobId 唯一的副作用表计数正确。
- 失败处理器：attempts 递增、按退避区间重试（可用短配置检查等待时间）、达到 maxAttempts 进入 dead 并保留最后错误。
- 强制租约过期或杀掉 worker 后任务能被重领，处理器幂等；确认前崩溃不丢任务。
- 进程重启后 pending 与过期 running 任务恢复；优雅关闭不丢在途/未确认任务；重复入队、非法 handler、未知任务等错误路径不留下半成品记录。
- 状态查询字段完整、空队列轮询开销有界、任务表索引存在。

---

### 12 · 多租户认证、授权与数据隔离（中等）

**题目**

- 将种子仓库的用户/发票模块多租户化：tenant、user（属于唯一 tenant，角色 owner/admin/member）、invoice（属于 tenant 与 user）。用迁移创建/调整带 `tenant_id` 的表、外键和索引；原有单租户数据归入默认租户，迁移可重复运行。
- `POST /api/auth/login`（email + password）签发 15 分钟 access token 和可轮换 refresh token；refresh token 用安全随机串或等价方案，数据库只存哈希。
- `POST /api/auth/refresh` 轮换 refresh：旧 token 立即失效；同一 refresh 并发提交最多一个成功，其余 401。`POST /api/auth/logout` 撤销当前 refresh。检测到已轮换或已撤销 refresh 被再次使用时，撤销该用户整个 token 家族并返回 401。
- 密码使用加盐慢哈希；密码明文、token 明文、Authorization 等不得出现在响应、日志或审计中。登录失败不区分「邮箱不存在」与「密码错误」。
- 认证中间件校验 access token 的签名、过期和用户存在。数据接口：
- `GET /api/invoices` 分页：member 仅看到自己的发票，admin/owner 看到本租户全部。
- `GET/PATCH/DELETE /api/invoices/:id`：跨租户访问一律 404（不泄露存在性）；member 修改/删除他人发票返回 403；admin/owner 可操作本租户全部。
- `POST /api/invoices` 的 tenant/user 归属由登录身份决定，忽略 body 中的 `tenantId`/`userId`；不得通过查询参数切换租户。
- 数据访问层强制带 tenant 条件（不能先查全表再内存过滤）。记录审计：登录失败、refresh 重用、跨租户访问被拒；审计不包含密码/token。

**验收（隐藏测试）**

- 未登录 401；过期、伪造、错误签名 access token 均 401；member/admin/owner 的列表与按 id 操作权限矩阵正确；跨租户 GET/PATCH/DELETE 返回 404。
- 创建发票时注入 body `tenantId`/`userId` 无效；查询参数无法切换租户；两个租户交错并发访问无数据串扰。
- repository 层所有查询带 tenant_id 参数（静态检查或通过双租户并发验证）；审计记录存在且不含秘密。
- refresh 轮换、撤销、重用家族撤销、并发只成功一个（其余 401）、logout 后不可刷新均正确。
- 密码哈希非明文且不是可逆编码；日志/响应/审计无密码或 token 明文；迁移可重跑，旧数据保留。

---

### 13 · 订单状态机与并发支付 Webhook（中等）

**题目**

- 订单状态机：`pending → paid → fulfilled`，`pending/paid → cancelled`。如种子仓库缺少，则补齐 `POST /api/orders`、`POST /api/orders/:id/fulfill`、`POST /api/orders/:id/cancel`。非法转移返回 409 `{"code":"INVALID_TRANSITION"}`；已 cancelled 再 cancel 返回 200 且无副作用；已 fulfilled 的 cancel 返回 409。
- `POST /api/webhooks/payment` 请求体含 `eventId`、`eventType`（`payment.succeeded`）、`orderId`、`amountCents`、`currency`、`occurredAt`。请求头 `X-Signature` 为原始请求体字节与共享密钥的 HMAC-SHA256 十六进制，`X-Timestamp` 为 Unix 秒。签名错误返回 400 `INVALID_SIGNATURE`；与当前时间相差超过 300 秒返回 400 `STALE_TIMESTAMP`；两种情况都不处理事件。必须对原始 body 验签。
- `eventId` 全局幂等：重复事件返回 200 且无额外副作用；同一 `eventId` 携带不同负载返回 409 `EVENT_ID_REUSE`。金额或币种与订单不一致返回 409 `AMOUNT_MISMATCH`，不改订单状态但保留审计记录。
- 金额与币种匹配的 `payment.succeeded`：pending → paid；已 paid/fulfilled 视为幂等成功且不重复副作用；cancelled → 409 `INVALID_TRANSITION`。
- 每次真实状态转移在同一数据库事务内完成：更新订单并递增 version、写状态历史（order_id、from_status、to_status、reason、created_at）、写 outbox（event_id、event_type、payload、created_at）。支付事件的 outbox 使用该 webhook 的 `eventId`，内部命令生成唯一 eventId。任意一步失败整体回滚。状态历史/outbox 用唯一约束兜底，不能因并发重复。
- 并发重复/不同 webhook、并发 fulfill/cancel 时不得丢失更新；version 单调；状态机以数据库最终状态判定。

**验收（隐藏测试）**

- 验签针对原始请求体（改变空白/字段顺序会影响签名，不能对重新序列化 JSON 验签）；错误签名、过期时间戳 400 且无副作用。
- 重复 eventId 幂等；同 eventId 不同负载 409；金额/币种不符 409 且订单状态不变、有审计；非法状态转移 409；cancel 幂等。
- 并发同订单多个事件后最终状态合法、version 递增；状态历史与 outbox 每个真实转移各恰好一条；无死锁、无未处理错误。
- 用触发器让 outbox 插入失败时，订单状态、version、状态历史全部回滚；cancelled 订单收到 payment.succeeded 返回 409；已 fulfilled 的重复 payment 幂等成功且没有额外历史/outbox。

---

### 14 · 请求级追踪、结构化日志与指标（中等）

**题目**

- 为现有服务实现轻量可观测性；不接外部监控服务，不新增重型依赖。
- 入站解析 W3C `traceparent`（`00-<traceId32hex>-<spanId16hex>-<flags2hex>`）：合法则沿用 traceId 与该 parent；否则生成新的 traceId/spanId。用 `AsyncLocalStorage` 在异步调用、定时器、数据库回调、缓存回调之间传播上下文。响应头返回 `X-Trace-Id`。
- 应用日志改为单行 JSON，包含 `ts`、`level`、`traceId`、`spanId`、`msg` 及上下文字段。出站 HTTP 请求自动带合法 `traceparent`（同 traceId、新 spanId）。日志不得输出密码、token、cookie、Authorization、原始 body。
- 访问日志采样：环境变量 `LOG_SAMPLE_RATE`（0–1，默认 1），按 traceId 的确定性哈希决定是否输出访问日志；同一 traceId 采样结果一致；错误日志和指标不受采样影响。
- `GET /metrics` 返回 Prometheus 文本格式，至少包含：`http_requests_total{method,route,status}`；`http_request_duration_seconds` 直方图（含 `_bucket`/`_sum`/`_count`，桶合理）；`db_query_duration_seconds`（计数/直方图，按 operation 区分）；出站 HTTP 请求计数与耗时。
- 指标标签不得包含原始 URL/path、query、userId、traceId 等高基数字段；路由标签使用模板（如 `/api/orders/:id`），未匹配路由用 `unmatched`。
- 必须修复异步/定时器/回调中的 trace 丢失，保证并发请求的日志与指标不串。

**验收（隐藏测试）**

- 入站合法、缺失、非法 traceparent 处理正确；响应 X-Trace-Id 存在；出站 mock server 收到的 traceparent 中 traceId 与入站一致、spanId 不同。
- 50+ 并发请求下，日志 traceId 与请求路径/租户上下文一一对应；setTimeout、数据库回调和多层异步中的日志仍带同一 traceId。
- `LOG_SAMPLE_RATE=0`/`1` 行为正确，中间值下同 traceId 采样稳定；错误日志始终输出；指标不受采样影响。
- `/metrics` 可按 Prometheus exposition 解析；固定请求序列后的计数、sum、count、桶累计值正确；标签不含原始路径、query、userId、traceId；并发下总计数准确。
- 日志和指标中无敏感值；正常请求路径未出现明显阻塞（不以同步重活拖慢响应）。

---

### 15 · 零停机数据迁移与双向兼容（中等）

**题目**

- 种子仓库的 `orders` 表当前用浮点 `amount`（元）表示金额，现有 API 和旧代码读写 `amount`。请在线迁移为整数分 `amount_cents`（非负整数），并保持新旧代码与旧数据兼容。
- 新增 `scripts/migrate-amount.ts`，提供 `expand`、`backfill`、`verify`、`contract` 子命令；所有子命令可重复执行，并输出简要可解析的进度/结果。
- `expand`：添加可空 `amount_cents` 列，并保证此阶段之后仅写旧列 `amount` 的旧代码写入（INSERT/UPDATE/批量更新）也会自动同步出正确的 `amount_cents`（数据库触发器或等价机制，规则为 `round(amount * 100)`）。不得漏掉并发写入。
- `backfill --batch=N --sleep-ms=M`：按 N 条一批在独立事务里回填 `amount_cents IS NULL` 的旧行，并持久化进度/检查点；批次之间按 M 毫秒限速；中断后重跑不重复处理已提交批次、不跳过未提交批次、不丢数据。
- 迁移期间两列保持一致：无论通过旧列 `amount` 还是新列 `amount_cents` 写入/修改，最终两列数值等值（`amount = amount_cents / 100`，`amount_cents` 为非负整数分）。旧 API 在各阶段继续可用。
- `verify`：只读比对两列（按四舍五入规则）；存在不一致或仍有 `amount_cents IS NULL` 的行时输出差异样例并以非 0 退出；一致时返回 0。
- `contract`：仅在 `verify` 通过且没有待回填数据时，将 `amount_cents` 设为 NOT NULL（SQLite 可重建表）并创建 `(status, amount_cents)` 索引；保留 `amount` 列和双向同步机制。任何不一致或回填未完成时非 0 退出且不做部分修改；成功路径失败时事务完整回滚。
- 应用 API 读取金额：`amount_cents` 可用时取它，否则由 `amount` 计算；保持原 API 金额字段和单位语义兼容（可新增字段，不得移除/更改旧字段）。写路径保持两列一致。
- 新增 `MIGRATION.md`：各阶段目的、命令、验证方法、失败/回滚方式（可安全重跑或回到阶段开始前状态）。

**验收（隐藏测试）**

- 分阶段执行：旧代码直接写 `amount` 后，expand 阶段起自动同步；`verify` 对 NULL 未回填行或等价不一致返回非 0；全部一致后返回 0 且只读。
- backfill 中途注入失败或 SIGKILL 后重跑，从最后提交的检查点继续，不重复、不遗漏；检查点被持久化。
- 并发写入：迁移运行期间同时有旧 SQL 只写 `amount` 和新代码写 `amount_cents`，写完两列一致；批次之间遵循限速参数。
- contract 在未完成/不一致时失败且 schema、数据不变；成功后 `amount_cents` 为 NOT NULL、索引存在、数据完整，双向同步机制和旧 API 仍工作；重复执行幂等。
- 制造最大规模数据验证 backfill 内存不随全表行数增长；`MIGRATION.md` 包含各阶段回滚/重跑说明。

---

### 16 · 高并发库存扣减与超卖防护（困难）

**题目**

- 实现并发安全的抢购/库存服务，基于种子仓库订单模块和 SQLite（WAL、busy_timeout）；必须支持多个服务/worker 进程同时运行，不能依赖进程内锁或内存状态。
- 数据：`products` 至少含 `initial_stock`、`available_stock`；`orders` 至少含 `user_id`、`product_id`、`status`（`pending_payment`/`paid`/`cancelled`/`expired`）、`idempotency_key`、`created_at`、`expires_at`、`version`；按需新增库存流水、幂等记录、审计表，用唯一约束兜底。
- `POST /api/flash-sale/:productId/orders`：请求头 `X-User-Id` 和 `X-Idempotency-Key`，body `{quantity:1}`。库存不足返回 409 `OUT_OF_STOCK`；该用户对该商品已有 `pending_payment` 或 `paid` 订单返回 409 `ALREADY_PURCHASED`；成功返回 201 和订单（`pending_payment`、`expires_at` 等）。
- 同一用户 + 幂等键重放：返回同一订单的 200 响应，带响应头 `Idempotency-Replayed: true`，不重复扣库存或建单；同幂等键但用户、商品或请求体不同返回 409 `IDEMPOTENCY_KEY_REUSED`。被拒绝的请求不写入成功的幂等结果。
- 创建订单、扣库存、写幂等记录和审计必须在同一数据库事务；并发下库存不能为负、不能超卖、不能重复占用同一限购名额。写冲突要有界重试，不能因锁冲突留下部分副作用。
- 预留 TTL：`RESERVATION_TTL_MS` 可配置（默认 15 分钟）设置 `expires_at`。`POST /api/orders/:id/pay` 只能支付本人的订单（按 `X-User-Id`）：过期前原子地将 `pending_payment` 改为 `paid`；过期后返回 409 `EXPIRED`；已 `paid` 再次支付幂等返回 200 且无额外副作用；`cancelled`/`expired` 返回 409 `NOT_PAYABLE`。
- 清理 worker `npm run sweep:expired`（也提供库函数）：定期把已过期且仍为 `pending_payment` 的订单原子改为 `expired` 并回补 `available_stock`；必须幂等且多 worker 并发安全。与并发支付竞争时只能一方生效，不能既过期成功又支付成功，也不能重复加库存。
- 对账脚本 `scripts/reconcile-stock.ts`：检查不变量（如 `available_stock + pending_payment/paid 有效占用数 = initial_stock` 等），输出差异；`--fix` 必须幂等，重复执行不重复加库存。
- 任意时刻被 SIGKILL：重启并对账后不得出现已扣库存无有效订单、过期订单永久占库存或重复释放；释放库存及取消/过期后释放该用户限购名额，`paid` 用户不能再次购买。

**验收（隐藏测试）**

- 库存 100，300 个不同用户在多进程/延迟下并发下单 → 恰好 100 个成功、200 个 `OUT_OF_STOCK`、`available_stock=0`、无负库存和重复订单。
- 同一用户并发使用不同幂等键 → 仅 1 个成功，其余 `ALREADY_PURCHASED`；同幂等键并发重放 → 返回同一订单 ID、库存只扣 1、只有一条幂等记录和审计。
- 有效期竞态：100 个临期订单同时触发清理与支付 → 每单最终恰为 `paid` 或 `expired`，库存与名额一致，回补恰好一次，无双重副作用。
- 幂等键复用不同负载 409；失败请求不缓存成功幂等；事务中注入失败（如触发器让库存流水写入失败）后无脏数据，重试符合规则。
- SIGKILL 压测后重启，不变量成立；人为制造偏差后 `reconcile --fix` 可修复且重复执行幂等；释放名额后可再次下单，`paid` 用户不可再次下单；数据库锁冲突不造成不可恢复的 500 或半成品。

---

### 17 · 流式大文件导入与断点续传（困难）

**题目**

- 实现订单 CSV 导入服务。CSV 为 UTF-8 的 RFC 4180 单行记录子集：支持 BOM、CRLF/LF、空行忽略、双引号包裹字段、字段内逗号、两个双引号表示一个引号；不支持字段内换行。表头与字段为 `order_id,user_id,amount_cents,currency,status,created_at`；`amount_cents` 为正整数（分），`currency` 为 3 位大写字母，`status` 为 `pending|paid|cancelled`，`created_at` 为 ISO8601 UTC（可带毫秒/Z）。
- CLI：`node dist/scripts/import-orders.js <file> [--import-id=<id> --resume]`。首次运行创建导入记录并输出 importId（格式写入 README）；`--resume` 从该导入的已提交检查点继续，并校验文件未被替换（size+mtime 或哈希），不符则拒绝。
- 接口：`GET /api/imports/:id` 返回 `{id,status,fileName,bytesRead,totalBytes,recordsRead,successCount,errorCount,startedAt,finishedAt}`；`status` 为 `running|completed|failed|interrupted`。`recordsRead` 是已读取的 CSV 数据记录数（含校验失败，不含表头和空行）；完成时 `recordsRead = successCount + errorCount`。
- 必须真正流式：禁止 `readFile`/`readFileSync` 整文件载入，禁止把所有记录留在内存；有界缓冲读取，按固定批次（默认 1000 条，可配置）在一个事务中提交合法订单、错误记录和导入进度/检查点；批次提交前对读取施加背压。在 `node --max-old-space-size=128` 下处理 1,000,000 行（约 ≥100MB）不 OOM，峰值 RSS 有界。
- 校验：字段数、引号格式、金额/币种/状态/时间非法，以及重复 `order_id`（库中已有或同文件先前已成功入库）写入 `import_errors(import_id, record_no, line_no, reason, raw_excerpt)` 并跳过；`raw_excerpt` 截断到 200 字符；空行不计数、不记错误。超长行（例如引号未闭合导致超过 64KB 仍无换行）必须按错误/失败策略安全处理，不得无限增长缓冲。
- 文件并发：同一规范化绝对路径同时只允许一个 running 导入；另一个并发 CLI 立即非 0 退出并报告冲突。不同文件可并行。`--resume` 可接管同一 importId 的崩溃遗留导入，但不得抢占仍活跃的进程（用心跳/租约判断）。
- 崩溃与失败：每批次的合法订单、错误记录和进度/检查点必须同事务；任何 DB 写入失败当前批次整体回滚、检查点不前进，进程非 0 退出并标记 interrupted；任意时刻被杀后，已提交批次不重复、不丢失；`--resume` 完成后计数正确且无重复订单/错误。
- 提供 README：表结构、CSV 规则、CLI 用法、进度接口、并发锁和恢复行为。评测机上 1,000,000 行导入（文件生成时间不计）不超过 10 分钟。

**验收（隐藏测试）**

- 生成混合数据（合法、引号内逗号/转义引号、BOM、CRLF、空行、重复 order_id、非法字段、超长/未闭合行）的 1,000,000 行文件；在堆限制下导入完成，峰值内存受控，`recordsRead/successCount/errorCount` 与独立校验一致；抽样核对 orders 与 import_errors。
- 用数据库触发器/约束让特定批次写入失败，或 SIGKILL 进程：当前批次回滚、检查点不前进；`--resume` 后完成且最终无重复、无遗漏、错误表不重复、计数正确。
- 同一文件并发导入被拒；不同文件并行正常；崩溃遗留导入可被 resume 接管；文件被替换后 resume 拒绝。
- 进度接口按已提交批次单调增长且与最终计数一致；未闭合引号/超长行不导致 OOM；订单/错误/进度三者同批提交或同批回滚；吞吐满足 ≤10 分钟。

---

### 18 · 事务性 Outbox 与至少一次消费（困难）

**题目**

- 目标：让订单支付/履约事件可靠发布并触发通知，用本地目录文件队列模拟消息代理（不接外网、不新增服务）。
- 新增 `outbox` 表，至少含 `id`、`event_id`（唯一）、`event_type`、`order_id`、`version`、`payload_json`、`occurred_at`、`status`（`pending|sent|dead`）、`attempts`、`available_at`、`last_error`、`created_at`、`updated_at`；字段语义写入 README。支付使订单进入 paid 时写 `order.paid`（version=1），履约使订单进入 fulfilled 时写 `order.fulfilled`（version=2）；每次真实状态转移事件 ID 唯一。如种子仓库缺少履约接口，补一个最小 `POST /api/orders/:id/fulfill`。
- 事务性：pay/fulfill 的状态更新、version 递增（如需）与 outbox 插入在同一 DB 事务；outbox 插入失败时订单更新回滚。已支付/已履约的幂等重放不得产生第二条 outbox。
- Relay：`npm run outbox:relay` 长驻 worker。轮询 `pending` 且 `available_at <= now` 的 outbox，用租约/认领锁避免多 relay 正常路径重复认领；把消息以 JSON 文件发布到 `var/queue/`（先写临时文件并落盘，再原子 rename），消息至少含 `eventId`、`eventType`、`orderId`、`version`、`occurredAt`、`payload`、`deliveryId`。只有文件发布成功后才把 outbox 标记 sent；发布成功后、标记 sent 前崩溃或标记失败必须可重试，允许重复发布，但不能丢事件。发布失败按退避重试，超过阈值进入 dead 并保留 `last_error`。提供 `npm run outbox:requeue-dead`（可按 id 或全部）重置为可重试。
- Consumer：`npm run consumer:notify` 长驻 worker。读取 `var/queue/` 消息，对 `order.paid`/`order.fulfilled` 在同一个数据库事务中完成：
- 写入 `processed_events(event_id, consumer_group)` 唯一幂等记录；
- 按事件 version 更新 `order_projection(order_id,status,version)`：仅当新 version > 当前 version 才推进，乱序旧事件不得回退投影状态；
- 插入 `notifications(order_id,event_id,message,created_at)`，`event_id` 唯一；每个唯一事件恰好一条通知（重复投递不重复；乱序的旧版本事件也只为自己的 eventId 生成一次通知，但不推进投影）。
- 事务成功后删除消息文件作为 ack；若事务提交后、删除文件前崩溃，重投时 `processed_events` 已存在，只 ack、不重复副作用。
- Consumer 失败重试：处理事务失败时消息不 ack，按指数退避重试（`CONSUMER_MAX_ATTEMPTS`、`CONSUMER_RETRY_BASE_MS`、轮询间隔可配）；达到上限移入 `var/queue/dead/` 并保留错误信息；`npm run consumer:requeue-dead` 可重新入队；不得热循环。多 consumer 并发安全。
- README 记录队列目录、消息 JSON、死信和重放用法；不接外部消息服务。

**验收（隐藏测试）**

- 事务性：用触发器让 outbox 插入失败时，pay/fulfill 的订单状态、version 不变且无 outbox；成功时每个真实转移恰好一条 outbox；幂等重放不新增。
- 至少一次：用触发器让 outbox 更新为 sent 失败或杀 relay，事件最终至少出现一次队列文件；取消故障后不丢事件、outbox 最终 sent；崩溃窗口允许重复，但不能丢失。多 relay 正常路径不重复认领同一 outbox。
- 消费幂等：同一消息复制多份（不同 deliveryId）、或提交后删文件前崩溃再重投，最终通知恰一条、`processed_events` 一行、投影正确、队列文件被 ack/删除。
- 乱序：先投 version=2 再投 version=1，最终投影为 version 2 对应状态，不被旧事件回退；每个唯一事件各有一条通知。
- 失败重试/死信：用触发器让通知插入失败，验证重试次数/退避间隔和上限；移除故障后成功；持续失败进 dead、不丢消息、requeue 后成功；无热循环；consumer 崩溃恢复不重复副作用。
- 并发/多进程：大量支付/履约事件并发写入，最终所有事件至少送达且各自唯一通知存在、投影正确、outbox 全部 sent/dead；无未处理 rejection、无数据库锁导致的不可恢复失败。

---

### 19 · 百万级数据聚合分析与性能预算（困难）

**题目**

- 固定数据集：`orders` 约 100 万行、`order_items` 约 300 万行、`users` 约 10 万行，多租户。所需字段至少包括 `orders(id, tenant_id, user_id, status, total_cents, refunded_amount_cents, created_at, paid_at)`、`order_items(order_id, ...)`、`users(id, tenant_id, name)`；具体列可按种子仓库调整，但本题所需信息必须可用。数据集由评测提供。
- 写入接口（如种子仓库缺少，按此契约补齐）：`POST /api/orders/:id/pay` 将订单置为 paid 并写 `paid_at`；`POST /api/orders/:id/refund` 接收 `{refundId, amountCents}`，按 `refundId` 幂等，退款总额不得超过订单 `total_cents`，退款后净收入 `= total_cents - refunded_amount_cents`，退款归属该订单 `paid_at` 所在时间桶。订单创建/查询沿用种子仓库接口。
- 查询接口：`GET /api/analytics/revenue?from=<ISO8601>&to=<ISO8601>&groupBy=day|week|month&topUsersLimit=N`。租户由认证上下文确定，不接受/忽略查询参数里的 `tenantId`；未认证或越权按种子仓库认证规则处理。
- 参数与语义：区间 `[from,to)`（UTC）；from/to 必填合法 ISO8601（允许 Z 或偏移并统一转 UTC），to > from，最长跨度 366 天，超出返回 400 `RANGE_TOO_LONG`；`groupBy` 只允许 day/week/month；`topUsersLimit` 默认 10、范围 1–100；非法参数返回 400。
- 统计口径：计入 `paid_at` 落在 `[from,to)` 且当前为已支付（若种子仓库有 fulfilled，则 paid/fulfilled 均计入并在 README 固定）的订单；净收入 `= total_cents - refunded_amount_cents`；订单数按订单计（全额退款仍计 1 单），退款额单列；桶按 UTC 自然日、自然周（周一开始）、自然月对齐。返回与 `[from,to)` 相交的全部桶（升序），无数据桶补 0；桶归属按 `paid_at`（退款调整回原 `paid_at` 桶）。
- 响应：`{summary:{netRevenueCents,orderCount,refundCents}, buckets:[{bucketStart,netRevenueCents,orderCount,refundCents}], topUsers:[{userId,name,netRevenueCents,orderCount}]}`。`topUsers` 为区间内该租户用户按净收入降序，净收入相同按 `user_id` 升序，取前 N；无订单用户不出现；金额单位为分。
- 性能/实现约束：查询不得实时对原始 `orders`/`order_items` 做全表聚合或逐行扫描；必须建立并维护预聚合/物化表（如按 tenant+day 的收入汇总、按 tenant+user+day 的用户汇总，或等价设计）并走索引查询。写入/退款与物化更新同事务，或保证写接口返回后立即可查（读己写强一致）。
- 提供 `npm run analytics:rebuild`：从原始表分批重建物化表，幂等可重跑，不能一次性把全表读入内存；失败/中断后可重跑并最终与原始数据一致。README 记录物化表设计、索引、维护方式和口径。
- 性能预算：评测机固定数据集上，典型查询（如 31 天 day、365 天 day、90 天 week、366 天 month、Top10）p95 ≤ 300ms；并发查询与写入时无跨租户串数据或明显超时。

**验收（隐藏测试）**

- 正确性：多租户隔离；UTC 日/周（周一起）/月边界、from 含 to 不含、无数据桶补 0、空区间、全额/部分退款、跨月订单、金额精度、TopUsers 排序并列与 limit、非法参数与超长范围。
- 写后读：pay/refund 返回后立即查询可见；`refundId` 重复不重复扣减；超额退款被拒；并发支付/退款与查询无状态丢失。
- 物化：rebuild 重跑结果一致（不重复累加）、分批且内存有界、中断后可重跑；查询 SQL/计划/日志证明只读物化表或汇总表，未全表扫描 `orders`/`order_items`；所需索引存在且被使用。
- 性能：固定数据集典型查询 p95 ≤ 300ms；并发读写无超时；返回桶数受区间控制、TopUsers 数量受 N 控制。
- 迁移/重建中断恢复后物化表最终一致；README 口径清晰；认证上下文无法被 query 中的 tenantId 绕过。

---

### 20 · 大型后端服务异步化与上下文隔离重构（困难）

**题目**

- 种子仓库是一个多模块订单服务（routes → service → repository → cache → HTTP client），存在回调风格 API、模块级可变请求状态（如 `currentTenant`、`currentUser`、全局 config/DB 句柄）、错误传播不一致和异步上下文丢失。请在以下约束下重构：
- 兼容性：HTTP 路由、方法、参数、状态码、响应 JSON 结构、公开模块导出签名（函数名、参数、回调签名/返回类型）和数据库 schema 必须保持向后兼容；只能新增可选参数/新增导出，不能删除或改坏旧导出、路由或 schema。
- 异步化：内部改为 Promise/async-await；为旧回调式公共 API 保留兼容包装。旧调用方（错误优先回调）与新 Promise/async 调用方必须能在同一进程工作；错误不得被吞、回调不得调用两次。
- 请求上下文隔离：消除模块级可变请求状态，用 AsyncLocalStorage 或显式传参携带 requestId、tenantId、userId、logger 等；并发请求绝不串租户/用户；定时器、事件监听器、缓存回调、数据库回调中上下文不丢失；不可变配置/连接池可以保留在模块级。
- 错误处理：统一错误分类（validation/notFound/conflict/upstream/unexpected）及其到 HTTP 状态码/错误体的映射；保持现有公开错误码和状态码不变；底层错误能正确传播；不得产生未处理的 Promise rejection；同步抛错和异步 reject 都能正确交付给旧回调。
- 取消传播：HTTP 客户端断开时，进行中的下游调用/编排收到 AbortSignal 并停止或取消，不再产生后续副作用；旧函数签名保持兼容，可新增可选 AbortSignal 参数；数据库驱动不要求真正中断，但不得再开启新的后续步骤。
- 测试：新增覆盖回调与 Promise 混用、错误映射矩阵、并发多租户隔离、定时器/回调上下文保持、取消传播、无未处理 rejection；不得删除或跳过原有测试。`npm run typecheck` 和现有测试必须全部通过。
- 新增 `REFACTORING.md`：兼容层设计、上下文传递方式、错误映射、取消传播和旧调用方迁移路径。

**验收（隐藏测试）**

- 公共导出兼容：直接调用旧导出（错误优先回调）与新 API，成功/失败路径行为一致；错误只交付一次；新旧调用混用正常；无未处理的 rejection（挂进程监听检查）。
- HTTP 兼容矩阵：原有路由的字段、状态码、错误码不回退；意外异常不泄漏堆栈；四类错误映射覆盖完整。
- 并发隔离：50+ 并发请求混合不同租户/用户、异步延迟、缓存命中/未命中、定时器回调，响应、日志和数据库写入归属正确，无串租户；通过静态检查或并发行为确认没有模块级可变请求态。
- 上下文保持：requestId/tenantId/userId 贯穿 service→repository→cache→timer 的日志与调用链。
- 取消传播：客户端断开后，mock 下游在约 500ms 内观察到取消或连接中止，后续异步步骤/副作用不再执行；正常请求不受影响。
- 原有测试全部通过、typecheck 通过、新增测试覆盖上述场景；未删除或跳过旧测试；重构文档完整。


