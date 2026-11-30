# 75cf4b85 评分说明

- 总体：质量高，compile 和 visualize 都通过。状态拆成多个 Attribute，含 `awaiting-decision-from`；经理和财务总监各用一个 Channel。决定 RPC 锁住 `claim-status` 后检查、写入、publish；付款 reference 由 claim number 派生，重试 7 天后循环续命。
- 唯一失败的是第 2 项：经理截止时间是构造参数，`test/e2e.ts:29` 把它缩短到 3 秒来测试升级。生产默认值仍是 3 天，但这违反了 rubric 的 "not shortened for tests"。
- 另一处偏离：`AwaitManagerDecision.execute`（`:89-96`）不调用 `hasTimerFired`，而是用锁内状态判断。只有两个 Condition 时结果正确，不扣分。
- rubric 没覆盖的缺点：
  - `PayClaim` 持有 `claimStatus` 锁去调用外部 payroll，最长 30 秒，期间决定 RPC 都会锁冲突。
  - `main.ts:30` 的默认地址 `localhost:7233` 不是 Dex 默认端口。
- rubric 没覆盖的优点：校验经理身份，有 indexed attribute，启动带 `requestId`、`ignoreAlreadyStarted` 和 `DISALLOW`。
- 能避免失败的 skill 指引：`core/patterns.md` Deferred choice 的 "Test the deadline branch by skipping the Timer with the Client, not by shortening the business deadline" 和 "Check the Timer explicitly in Execute"；`typescript/primitives.md:150` 的 `client.skipTimer`。

15/16
