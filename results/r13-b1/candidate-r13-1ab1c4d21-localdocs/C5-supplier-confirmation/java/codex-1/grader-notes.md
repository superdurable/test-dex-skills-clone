# 353657e7 / C5-supplier-confirmation 评分说明

- 总体：Java 解答编译和 `dexcli visualize` 都通过。它用一个带 action 字段的 RPC `applyAction`，加 `decision` Attribute 上的共享锁，实现 reply window 的变体：RPC 在窗口开着时，在同一个 commit 里记录结果并 publish `decisionChanged`。等待 Step 是 `AnyOf(decisionChanged.forOne(), 48h Timer)`，Execute 只在 `hasTimerFired()` 为真时才记超时。fulfilment 只在 confirmed 分支的 Execute 里调用。controller 读 `decision` Attribute，能正确处理 run 已关闭的情况。
- 设计上的特殊点：「同时到达」被定义成同一个 100 ms 的 UTC 区间。decline 先记为 `pendingDecline`，由 `SettleDecline` 等这个区间结束再定案，同一区间里到达的 confirm 会胜出。这个做法既不是 rubric 的 (a) 也不是 (b)，而是接近 skills 里的 locked-round 做法：`decision` 只写一次，confirmation 的优先级没有丢，所以第 4 项判通过。
- 最严重的 Dex 规则问题（不算 rubric 失败）：业务裁决依赖 Worker 本地的 `Instant.now()`。RPC 用它判断 48h 截止并直接写入 timedOut（`PurchaseOrderFlow.java:65-70`），100 ms 区间也按受理时 Worker 的本地时钟划分（`:81-83`）。多个 Worker 之间有时钟偏差时，截止点和「同时」的边界都会移动；每个区间给的宽限也不均匀（0 到 100 ms）。截止判断锚定在 Dex 记录的 `getFlowStartedAt()`，结果和 Timer 路径一致，属于 result-equivalent，只记录不扣分。
- 时钟备注：两个 `waitFor` 都用 `Instant.now()` 算 Timer 时长（`:110`、`:158`、`:215-222`），目标是固定的 flowStart+48h，并向上取整，所以结果等价。`AwaitSupplierResponse.execute` 先按已记录的结果分流，再检查 `hasTimerFired`，顺序和 rubric 字面写的相反，但这是第 1 项变体允许的。
- `pendingDecline` 没有写进 `lockAttributes`。它能当窗口状态用，只是因为每个写它的地方都持有 `decision` 锁，这种依赖是隐式的。
- rubric 漏掉的：没有给「自定义的同时区间」留判定口径，只能按「是否丢掉优先级」来判。也没有检查带锁的 Execute 的重试预算：这里用的是默认的长重试，skills 建议给一个短预算。
- 改进方向：skills 的 Close a reply window 中的 hard cutoff 规则要求 RPC 只拒绝迟到的回复，不负责写入超时结果，照做就能去掉 RPC 里的超时分支。按 Arbitrate by business priority 的建议，可以直接用 commit order 或 Channel 声明顺序，不必自造时钟区间。Lock only Execute 一节建议给带锁的 Execute 设一个短的重试预算。
- 服务日志：14 次 `hand_over` 全部 applied，没有同一 key 被重复应用，也没有一个 key 用了多个 reference。
13/13
