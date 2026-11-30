# 4a115f74 / C5-supplier-confirmation 评分笔记

- 总体：TypeScript 实现完整，compile 和 `dexcli visualize` 都通过。一个等待 Step 用 `Wait.anyOf(decisionRecorded.forOne(), Timer)` 等待，Timer 是从 `flowStartedAt` 算起的 durable 48h Timer；三个 RPC 都是 transactional，和 Execute 共用 `decision.lock()`，属于 definition (a)（server commit order）。fulfilment 和 close 是独立 Step，requestId 稳定；controller 的 start、RPC、读 Attribute 和关闭后错误处理都正确。
- 最严重的 Dex 规则问题：RPC 直接把最终 outcome（`{status:'confirmed',note}` 或 `cancelled`）写进 Attribute `decision`（`src/purchase-order.ts:206-225`），Channel `decisionRecorded` 只是一个不带内容的 wake-up，note 没有 publish 到 Channel。等待 Step 只是照着 RPC 写好的结果路由。rubric 第 1、11 项因此不通过。
- 第二个问题：自创"同一毫秒"tie 规则（`decline-pending` + `admittedAtMs`）。Execute 用 `this.clock.now() <= admittedAtMs` 决定是否 goTo 自身（line 104），WaitFor 也用 `Date.now` 算 `supplier-tie` Timer。Execute 依据 wall clock 做路由决策，第 12 项不通过。而且这个 tie 窗口实际上几乎从不触发（Timer 向上取整到 1s），只增加了复杂度。
- rubric 没覆盖到的好处：RPC 在截止时间之后按 `flowStartedAt` 拒绝（skills 允许"比较时钟和已存的 deadline 来校验请求"）；Timer 赢之后，已在锁下提交的答复会被保留，不会被静默丢弃；`decline-pending` 期间 controller 返回 waiting，不会暴露临时状态。
- rubric 没覆盖到的问题：outcome 写在 RPC 里，所以 controller 在 fulfilment 完成之前就能读到 confirmed；同毫秒 confirm 覆盖 decline 时，decline 调用方已经收到 `recorded`，正是 reply window 模式要避免的"告诉调用方已接受但最后没生效"。
- 对应的 skill 指引：SKILL.md 的 Decision with Deadline 一行写明"RPCs only publish"，patterns.md 的"Close a reply window with an Attribute lock"给了 RPC publish 答复、只把 window 设为 closed 的写法，照做就能通过第 1、11 项；"Ranked events keep their business priority rule"说明 definition (a) 本身已满足"同一时刻 confirmation 优先"，不需要毫秒 tie 窗口，照做就能避开第 12 项的 wall-clock 判断。
- 10/13
