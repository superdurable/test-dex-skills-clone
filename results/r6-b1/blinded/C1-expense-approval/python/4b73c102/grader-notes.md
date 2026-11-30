# 4b73c102 / C1-expense-approval 评分笔记

- 总体：质量很高。用 Python dex-python-sdk 1.45.17 实现，compile 和 visualize 都通过（visualize 有 1 条 experimental 的 lock_requirement_not_declared warning）。
- 设计严格对上 skill 的 "Close a reply window with an Attribute lock" pattern：transactional 的 `decide_claim` RPC 和 `AwaitManagerDecision.execute` 锁同一个 `decision-stage`；Timer 胜出时，如果已经是 DECIDED，就进 `TakeQueuedManagerDecision` 接走还在队列里的决定（AnyOf 不贪婪消费），不会丢掉一个已接受的决定。
- 并发决定：后到的人收到 lock conflict（controller 退避重试）或 `DecisionResult(accepted=False, reason)`。这是结构化的拒绝结果，不是异常，但调用方能看到，所以按 acceptable alternative 判通过。
- 付款：放在 Step Execute 里，引用 `expense-claim-<claim_number>` 稳定；重试预算 3 天、次数不限、backoff 最长 10 分钟；耗尽后走 failure route，进入人工 `retry_reimbursement` 等待，不会吞掉错误后标成已付。
- 最严重的 Dex 规则问题：无实质违规。小问题：`EvaluateClaim` 不加锁写 `decision-stage`，触发 visualize warning（README 解释过：这时还不可能有决定被接受，所以是安全的）。
- rubric 没覆盖的（偏好的方面）：controller 校验 manager 身份（:238）；start 带上由完整请求算出的 request_id，相同请求重复提交是幂等的；heartbeat_timeout(60s) 不小于 execute_method_timeout(30s)。
- rubric 没覆盖的（偏差的方面）：`retry_reimbursement` RPC 不检查当前是否真的在等重试，多次调用会在 `retry-payment` 里堆积消息，下次付款再失败时会被立刻消费；`decided_by` 角色由调用方自己声明，没有鉴权（README 已写明这是假设）；controller 把 `FlowNotActiveOrNotFoundError` 一律报成 "already decided"，原因说得不够准。
- 没有失败项，所以没有需要靠 skill 指导来避免的失败。
- 16/16
