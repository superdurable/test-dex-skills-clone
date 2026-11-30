# b2f258bd / C5-supplier-confirmation 评分笔记

- 总体质量高：一个 `AwaitSupplierReply` Step 用 `Wait.anyOf(confirmations, declines, buyerCancellations, Timer)` 做 deferred choice，Execute 先查 `hasTimerFired` 再按确认、拒绝、取消的顺序取结果；履约只在 `HandOffToFulfilment` 中，结果同时写进完成输出和 `orderState` Attribute。编译和 `dexcli visualize` 都通过。
- 优先级按定义 (b) 实现（`AnyOf` 声明顺序加 Execute 检查顺序），README 也写明了，符合 skill 的 "Ranked events keep their business priority rule"。
- 最严重的 Dex 规则偏差（不影响打分）：`waitFor` 里的 `timerDelay` 用 `getFlowStartedAt()+48h - Instant.now()` 算剩余时间（PurchaseOrderFlow.java:112-120）。skill（core/patterns.md:370、SKILL.md 中 "Never re-derive the remaining time from a stored timestamp"）要求直接用一个完整的 `Timer(48h)`。这里 Timer 从 Flow 开始就排上，结果仍是 48 小时，所以不算业务错误；但代码更多，还依赖 Worker 和 Server 的时钟一致（README 自己承认了这一点）。
- RPC 用 Worker 时钟拒绝晚到的回复（:101），skill 明确允许（"rejecting a late reply is fine"）。
- RPC 没有锁：确认和拒绝可能都返回 `true` 并都发布，但只有一个被采用；controller 忽略 RPC 的 boolean，等 Flow 结束后读真实结果，所以调用方看到的结果是对的。rubric 没有要求 RPC 的返回值如实表示“已被采用”，这是 rubric 漏掉的一个小的 UX 问题。
- 做得好但 rubric 没覆盖的：start 用 `IdReusePolicy.DISALLOW` 加 `requestId` 和 `ignoreAlreadyStarted` 做幂等启动；启动时写入初始 `WAITING` Attribute；输入校验完整；Execute 兜底时抛 `IllegalStateException`。
- 没有失败项，所以没有需要回溯到哪条 skill 指引的失败。

rubric_passed/rubric_total: 13/13
