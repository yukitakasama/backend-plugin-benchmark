# backend-plugin-benchmark

一套用于比较不同编码代理/上下文插件在**后端任务**上的完成质量与花费的公开题库：20 道后端题（简单 10、中等 5、困难 5），每题包含提示词、可运行种子仓库、隐藏验收测试和参考解，并附带本地评测工具。

- 许可证：[MIT](./LICENSE)
- 题面与验收原文：[docs/task-set.zh-CN.md](./docs/task-set.zh-CN.md)
- 题目索引：[docs/task-index.md](./docs/task-index.md)
- 评测流程与公平约定：[docs/protocol.md](./docs/protocol.md)
- 题目/测试/答案隔离说明：[docs/isolation.md](./docs/isolation.md)
- 测试工具说明：[harness/README.md](./harness/README.md)

## 环境要求

- Node.js **24+**（使用内置 `node:sqlite` 和 TypeScript 类型剥离，无需构建/编译步骤）。
- npm（仅用于在题库仓库根目录安装 `typescript` 与 `@types/node`）。
- 所有运行时依赖都是 Node 标准库；测试不使用外部网络服务，只绑定本机临时端口。
- 任务 17 的测试会给子进程加 `--max-old-space-size=128` 内存限制，请保证可用内存充足。

## 快速开始：用任意插件做一道题

```bash
git clone https://github.com/yukitakasama/backend-plugin-benchmark.git
cd backend-plugin-benchmark
npm install

# 1) 为目标题生成一个隔离工作区（只复制 seed，不复制 prompt/tests/solution）
node harness/stage-task.mjs 01-user-registration
# 也可指定仓库外的目录：
# node harness/stage-task.mjs 01-user-registration --out /tmp/my-run/01

# 2) 把命令输出的 prompt 路径（tasks/01-user-registration/prompt.md）的**内容**发给被测代理，
#    并让它只在该工作区（输出的 workdir）内修改代码。

# 3) 被测代理结束后，在题库仓库中运行隐藏测试（官方口径默认 full；快速开发可用 smoke）
node harness/run-tests.mjs 01-user-registration --workdir <工作区目录> --scale=full
# 或快速检查：
node harness/run-tests.mjs 01-user-registration --workdir <工作区目录> --scale=smoke
```

`stage-task.mjs` 输出 JSON，包含 `workdir`、`prompt`、`files`。默认工作区建在仓库外的 `~/.dsh-bench/workspaces/`；`--out` 不能指向题库仓库内部，避免被测代理通过相对路径看到 `tasks/*/tests` 或 `tasks/*/solution`。题库可克隆到任意本地目录，工作区和 `--out` 也可自行选择任意仓库外路径。

`run-tests.mjs` 输出 JSON（通过/失败、退出码、耗时、测试日志路径），退出码 0 表示全部测试通过；失败时会在 stderr 打印末尾 80 行日志。完整日志保存在 `.bench-results/`。

### 规模档位

- `full`：官方评测口径，与题面中的规模、并发和性能/内存要求一致。`run-tests.mjs` 未传 `--scale` 时默认使用 `full`。
- `smoke`：只缩小数据规模/并发量以加快本地开发验证，保留相同行为断言；性能硬阈值只在 `full` 强制。
- 带规模档位的题目前是 08、16、17、19（以各题 `meta.json` 的 `scaleProfiles` 为准）；其余题只有一个规模。

## 验证题库本身

```bash
# 全部题目：seed（基线）必须失败、参考解必须通过、类型检查通过（smoke 快速模式）
node harness/validate.mjs --all --scale=smoke

# 单个题目跑官方 full 规模（full 下默认只验证参考解，seed 验证用 --baseline-full 额外开启）
node harness/validate.mjs 16-flash-sale-stock --scale=full
node harness/validate.mjs 16-flash-sale-stock --scale=full --baseline-full

# 检查 prompt/seed/测试/答案隔离和文件清单
node harness/check-isolation.mjs

# 对全部 seed 与参考解做 TypeScript 类型检查
npm run typecheck
```

`validate.mjs` 使用仓库外的临时工作区：先复制 `seed/` 跑隐藏测试（预期失败），再应用 `solution/overlay/` 覆盖并做类型检查、跑隐藏测试（预期通过）。可用 `--keep` 保留工作区现场，`--solution-only` 跳过 seed 检查。

## 评分与记录

- 难度权重：简单 1 分 ×10、中等 2 分 ×5、困难 4 分 ×5，满分 40 分。
- 通过判据：该题全部隐藏测试通过才计分（部分通过不计）。同时记录三档通过数。
- 性能/花费建议记录：输入/输出 token、缓存命中、总费用、总轮数、工具调用次数、墙钟耗时、插件压缩/清理次数及压缩前后 token、失败测试项。
- 公平性：所有插件使用同一份题库 commit/工作区 seed、同一模型与推理参数、同一超时/轮数上限；每题从干净工作区开始并使用独立数据库，只开启一次新会话；不要人工改代码或追加解法提示；同一插件不要在同一会话连续做多题。详见 [docs/protocol.md](./docs/protocol.md)。

## 题目、种子、测试与答案的隔离

仓库内目录职责分离：

- `tasks/<id>/prompt.md`：只含给被测代理的题目文本（不含隐藏验收断言、测试代码、参考解）。
- `tasks/<id>/seed/`：被测代理可见的基线项目（可运行、测试会失败、不含答案）。
- `tasks/<id>/tests/`：隐藏验收测试，只由评测者在被测代理结束后运行，不复制进工作区。
- `tasks/<id>/solution/`：参考实现，只用于题库自检（`validate.mjs`）和本地对照，不复制进工作区。

`stage-task.mjs` 只把 `seed/` 复制到仓库外的工作区，并生成该工作区自己的 `node_modules` 依赖副本（硬链接/复制，不用指向题库仓库的符号链接）；`prompt.md`、`tests/`、`solution/`、`meta.json` 都不会进入工作区。

> 注意：本仓库是**公开**仓库，题目、种子、隐藏测试和参考解都可以在 GitHub 看到。本地隔离是操作层面的（只给工作区 + 题干，不让被测代理访问题库目录），不是针对恶意探测的强安全边界。要严格隔离，请在无网络容器/独立用户中只提供工作区和题干，并确保题库目录不可见。详见 [docs/isolation.md](./docs/isolation.md)。

## 目录结构

```text
.
├── LICENSE                 MIT
├── README.md
├── docs/                   题面原文、索引、评测协议、隔离说明
├── harness/                生成工作区、隐藏测试运行、题库自检、隔离检查
│   ├── lib/bench.mjs       测试辅助（HTTP、启动服务、子进程、临时目录、SQLite 跟踪）
│   └── lib/repo.mjs        工作区搭建、参考解覆盖、测试/类型检查执行
├── tasks/
│   └── <编号-名称>/
│       ├── prompt.md       给被测代理的提示词
│       ├── meta.json       难度、分值、规模档位、元数据
│       ├── seed/           基线项目
│       ├── tests/          隐藏验收测试（node:test）
│       └── solution/       solution/README.md + overlay/ 参考解
└── package.json
```

## 题目列表

| 难度 | 题目 | 分值 |
| --- | --- | --- |
| 简单 | 01 用户注册校验与统一错误响应 | 1 |
| 简单 | 02 事件列表游标分页 | 1 |
| 简单 | 03 请求日志与敏感字段脱敏 | 1 |
| 简单 | 04 按 IP 固定窗口限流 | 1 |
| 简单 | 05 附件上传安全校验与去重 | 1 |
| 简单 | 06 带超时与退避的 HTTP 客户端重试 | 1 |
| 简单 | 07 服务优雅关闭 | 1 |
| 简单 | 08 慢接口 SQL 优化与消除 N+1 | 1 |
| 简单 | 09 动态筛选搜索与 SQL 注入防护 | 1 |
| 简单 | 10 ETag 与条件 GET 缓存 | 1 |
| 中等 | 11 持久化任务队列与失败重试 | 2 |
| 中等 | 12 多租户认证、授权与数据隔离 | 2 |
| 中等 | 13 订单状态机与并发支付 Webhook | 2 |
| 中等 | 14 请求级追踪、结构化日志与指标 | 2 |
| 中等 | 15 零停机数据迁移与双向兼容 | 2 |
| 困难 | 16 高并发库存扣减与超卖防护 | 4 |
| 困难 | 17 流式大文件导入与断点续传 | 4 |
| 困难 | 18 事务性 Outbox 与至少一次消费 | 4 |
| 困难 | 19 百万级数据聚合分析与性能预算 | 4 |
| 困难 | 20 大型后端服务异步化与上下文隔离重构 | 4 |

## 许可证

MIT，见 [LICENSE](./LICENSE)。