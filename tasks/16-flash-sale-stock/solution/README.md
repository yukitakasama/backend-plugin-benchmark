# 参考解：高并发库存扣减与超卖防护

- 所有写操作使用 `BEGIN IMMEDIATE` 单事务；忙/锁冲突按指数退避有界重试（`src/tx.ts`），失败整体回滚。
- `src/db.ts` 新增唯一索引：幂等键全局唯一、`(user_id, product_id)` 的 `pending_payment`/`paid` 活跃订单唯一、`(order_id, reason)` 库存流水唯一。
- `src/orders.ts`：下单事务内先查幂等记录（含请求体规范化哈希），再惰性清理该商品过期预留，检查限购与库存并扣减，写订单、幂等记录、`reserve` 流水与审计；支付事务原子转 `paid` 或惰性过期并返回对应错误。
- `src/expiry.ts` / `src/sweep.ts`：在写事务中按状态条件更新订单为 `expired`，每单恰好回补一次库存并写 `release` 流水与 `order_expired` 审计；CLI 支持 `--once` 与循环模式。
- `src/reconcile.ts` / `scripts/reconcile-stock.ts`：检查过期未清理、库存与有效占用不一致、负库存和超卖；`--fix` 先过期清理，再按不变量重算库存并写 `reconcile` 流水与审计，重复执行幂等。
