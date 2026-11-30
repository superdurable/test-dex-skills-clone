# 15725f93 (TypeScript) 评分说明

- 整体质量较高：RPC 只校验并 publish；有分块和保留规则；分页一次读完；`outcome` Attribute 记录怎么结束的；空闲关闭也检查 `endRequests`，并清除被抢先写入的 `outcome`。
- 最严重的问题（第 5 项失败）：卖家结束后排空 bids 的路径是死循环。
  - 卖家结束时如果还有 bid 在排队，`EndLotBySeller` 回退到 `AwaitLotActivity({pendingEndNote})`。
  - 这个 Step 只等 bids，没有 Timer（`lot-flow.ts:134-136`），记录完后又回到它自己（153），永远不会再进入 `EndLotBySeller`。
  - 此时 `outcome` 已经写入，`placeBid` 会拒绝所有新 bid（254），这个 run 会永远停在等待状态，不会完成。
  - 已排队的 bid 会被记录，状态也显示已结束，但 Flow 一直不关闭。
- 次要问题：`AwaitLotActivity` 给 `ledger` 和 `current` 加了 Step 锁（129）。它本来就是唯一的 writer，这些锁不需要，但不扣分。
- rubric 没覆盖到：最新一页可能只有 1-50 条（按块分页）。这和参考答案一致。
- 失败原因：
  - 第 5 项：agent-slip。`dex-app-builder/references/core/patterns.md:405` 的伪代码写明 `if pendingResolution: goTo(Resolve, pendingResolution)`；第 423 行写明 "that Step records the remaining replies and moves to Resolve again"。agent 漏掉了回到关闭 Step 这一步。

15/16
