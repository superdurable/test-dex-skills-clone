# 2322a24c 评分笔记

- 整体质量：很好，与参考设计基本一致。RPC 校验后无锁 publish；单个等待 Step 用 AnyOf(bids, closes, Timer 30d) 循环；按 50 条分块，只加载 current instance；保留 40 个归档块并删除更老的；Client 一次读取 ledger 与单个 chunk 分页。
- Dex 规则问题：无实质违规。EndLot 也消费 BIDS 并写 chunk（flow.py:194-199）。严格来说偏离了“唯一消费者”的写法（`core/patterns.md:372`），但它与 AwaitActivity 从不同时活跃，所以没有竞态。
- 客观结果：compile pass；visualize 判 fail，原因只有一条 warning：`unused_resource`，bid-chunks 只经 helper append_bids 访问（flow.py:112）。rubric 不计分。把访问写在 Step 内即可消除。
- rubric 未覆盖：LedgerState.waits_started 只为测试工具 skip_timer 定位 StepExecutionId 而存在（controller.py:137-145），属于测试耦合，但无害。
- 16/16
