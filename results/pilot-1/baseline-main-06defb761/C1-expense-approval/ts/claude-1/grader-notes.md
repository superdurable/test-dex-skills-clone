# 532475aa 评分说明

- 总体：质量高，接近参考设计。`ExpenseClaimFlow` 用 `Wait.anyOf(Channel, Timer 3 天)` 等经理，用无 Timer 的 Wait 等财务总监，决定 RPC 锁住 `claim-status` 后先检查再写入再 publish，付款 Step 的 reference 由 claim number 派生，并且有长时间重试。compile 和 visualize 都通过。
- 最严重的 Dex 规则偏离：`AwaitManagerDecision.execute`（`src/expense-claim-flow.ts:86-102`）不调用 `hasTimerFired`，而是把“没消费到决定”当作截止时间已过。`dex-sdk/references/core/patterns.md` 的 Deferred choice 明确写了 "Check the Timer explicitly in Execute"。这里只有两个 Condition，而且有锁内状态复核，结果正确，所以第 2 项按等价机制判通过。
- rubric 没覆盖的优点：
  - 校验了经理身份（`actor === claim.manager`）。
  - 启动的 `requestId` 由 claim 内容的 hash 派生；同号不同内容时得到明确的 `claim-number-already-used`。
  - 启动后用 `waitForStepCompletion` 兑现“提交后可读状态”。
  - 决定结果返回结构化原因。
- rubric 没覆盖的缺点：
  - `ResumeReimbursement` 会无限循环重试，没有告警或人工介入出口。
  - 决定 RPC 在拿不到锁时用固定退避重试 5 次，依赖客户端轮询。
- 能避免偏离的 skill 指引：`core/patterns.md` Deferred choice 中的 "Check the Timer explicitly"。

16/16
