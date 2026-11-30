# 34e163bd / C1-expense-approval 评分笔记

- 总体：Go 实现，编译和 `dexcli visualize` 都通过；真实调用 payroll 服务，reference 用 `ctx.FlowID()`，超时后重试被判为 duplicate，没有重复付款。payroll 重试为 24h `TotalDuration`，之后经 `ResumeReimbursement` 等 5 分钟再进新一轮，能覆盖停机数小时；决定 RPC 锁住 `claimReview`，并发时只有一个决定生效，输家得到 409。
- 最严重的 Dex 规则问题：审批规则和状态归 controller，不归 Flow。是否超过 500 USD 和 72h 截止时间都在 `Controller.Submit` 里用 `newReview(claim, ..., time.Now())` 算好（`controller.go:30`、`claim.go:126-134`），作为 initial Attribute 写入。Flow 只按算好的 status 路由。任何其他 Client 都能直接把 status 设成 approved，跳过审批。
- 时钟：截止时间锚在 controller 主机的时钟上，不在 `ctx.FlowStartedAt()` 上。`SubmitDecision` 又用 RPC Worker 的 `time.Now()` 判断现在该谁决定（`flow.go:85-86`），和持久 Timer 并存，两个截止判断取决于不同主机的时钟。`WaitFor` 里的 `time.Until(stored deadline)` 本身结果等价，只记录不扣分。
- 状态可见性：`paid` 和按时钟推出的 `awaiting_finance_director` 只在 controller 的 `view()` 里推导（`claim.go:136-157`），`claim-review` Attribute 付款后仍是 approved。直接读 Attribute 的 Dex Web 看到的状态和 controller 返回的不一致。
- 替代机制（判 pass）：没有 decision Channel 加 `AnyOf`，改为只等 Timer 的 `ManageReview`，加上 RPC 的 `CancelSteps(ManageReview)` 和 `NextSteps(ReimburseExpense)`。RPC 和 Timer 的 Execute 都锁 `claimReview`，所以 Timer 和决定谁先到都被串行处理。升级后 `ManageReview` 返回 DeadEnd，run 保持打开，只能由 director 的 RPC 推进，没有截止时间。
- rubric 没覆盖的优点：actor 身份校验（403），用 `Idempotency-Key` 派生 RPC RequestID，重复提交相同 claim 返回 202、payload 不同返回 409，金额按整数 cents 处理。
- rubric 没覆盖的问题：run 永远不完成（付款或拒绝后都是 DeadEnd，没有 completion Step）；`autoApproveLimit` 和 `managerWindow` 是常量，测试无法覆盖 72h 配置。
- 照 skill 做就能避免的失败：
  - item 1 和 10：`core/client.md` 的 "The Flow owns decisions and status"（"When an initial status depends on those rules, compute it in the first Step"）。
  - item 14：`go/primitives.md` 要求用 `ctx.FlowStartedAt()`，不用 `time.Now()`；截止判断只交给持久 Timer 和它的 Execute。

13/16
