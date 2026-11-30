# 4ba23ff9 / C5-supplier-confirmation 评分备注

- 总体质量高：一个等待 Step 用 `Wait.anyOf(confirmations, declines, buyerCancellations, Timer)` 决定结果，`outcome` Attribute 由 Execute 和加锁的 cancel RPC 写入，controller 用 `getAttributes` 读取；fulfilment 只在确认分支的 Step 里调用，引用 `${orderId}/fulfilment` 跨重试稳定。compile 和 visualize 都通过。
- 设计是 (a)/(b) 的混合：RPC 与 Execute 共享 `outcome` + `supplierReplies` 锁；第一个答复被 wait 消费之前（`size()>0`）允许第二个答复进入，同一次 wait 评估里按 AnyOf 声明顺序确认优先，即 item 4 定义 (b)；Timer 抢先时 Timer 分支从 `supplierReplies` 里取截止前已接纳的答复，也是确认优先。
- 没有发现违反 Dex 规则的严重问题。需要记录的时钟用法（按 item 12 判为结果等价，不扣分）：`waitFor` 用 `flowStartedAt + 48h - Date.now()` 计算 Timer 时长并向上取整到秒，锚点是 Dex 记录的 Flow 开始时间，截止点不会移动；RPC 用 `Date.now()` 和同一截止点比较来拒绝迟到答复，SKILL.md 明确允许。只有 Worker 与 server 时钟偏差时，Timer 触发后、Execute 前进入的答复才可能被 Timer 分支采纳，按 skill 对 Execute 首个状态快照的说明属可接受边界。
- 可以更简单：直接用 48 小时 Timer 就能满足需求，按时钟算剩余时间和 `size()` 判断"第一个答复是否已被选中"都增加了理解成本。
- Execute 先检查 Channel 结果再检查 `hasTimerFired`，与 rubric 写的"先检查 Timer"顺序不同；因为 AnyOf 只让选中的条件消费，结果等价，判通过。
- rubric 没覆盖的优点：输入校验（note 长度）、RPC 返回 disposition 回执、`RpcLockConflictError` 有界重试、`requestId` 去重、README 说明保留期。rubric 没覆盖的风险：Step 的 `executeRetry` 只有 3 次、5 秒，Execute 意外失败时 Flow 会失败而不是重试到成功。
- 对应的 skill 指引：SKILL.md 的 "Ranked events keep their business priority rule"（定义 (b) 与 Timer 胜出时的快照说明）和 "Deadlines that trigger work are durable Timers"（允许用时钟校验迟到答复），本解都遵守了。

rubric_passed/rubric_total: 13/13
