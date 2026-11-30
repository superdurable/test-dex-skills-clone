# C7-adoption-withdrawal / 4b1ac813 评分说明

- 整体质量：较高。HomeVisitFlow 是独立 Flow，由 Client 以稳定 ID `adoption-<n>` 启动，带 21 天 Flow timeout；访问结果通过 `reportVisitResult` RPC 发布到 Channel 唤醒申请，withdraw 走 Channel，`StopFlow` 在 Execute 中，Client 由构造函数注入。compile 和 visualize 都通过（只有 `start_input_unresolved` 警告）。
- 最严重的 Dex 规则问题（第 6 项失败）：`ResolveCounselorDecision` 在决定已被消费后，仍然 `anyOf(withdrawals, 1s Timer)` 等待撤回（`adoption-application-flow.ts:162`）。`decide` 也不改 status，所以 `withdraw` RPC 在决定之后仍会被接受（`:252-257`），把已做出的批准或拒绝改成 withdrawn。这违反了 "A withdrawal after the counselor's decision changes nothing"。
- 同一个 1 秒 "settlement window" 也出现在 `ResolveHomeVisit`：失败访问结果到达后 1 秒内的撤回会把 declined 改成 withdrawn。这超出了题目语义，但 rubric 没有单独打分。
- rubric 没覆盖的问题：`AwaitHomeVisit` 用 60 秒 Timer 加自身 `goTo` 循环，从 Execute 通过 Client 轮询另一个 Flow（`describeFlow` + `getAttributes`），21 天内最多约 3 万次 Step 执行，history 很重。skills 的 Polling 规则要求用有界的循环；在已有 Channel 唤醒时，这个兜底轮询基本不需要。
- rubric 没覆盖的优点：withdraw RPC 和 Execute 用 `applicationState` 锁和 status 标记，即使 Timer 先被选中，撤回也能赢；partner 直接启动走同一个 21 天上限；stop 用 `TERMINATE`，与员工的 `CANCEL` 区分开，重试后可以识别是否是自己停的。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 "Cancel with child Flows" 写明 "A cancel that arrives after the last decision was consumed ... cannot change the outcome"，决定被消费后应直接 `gracefulComplete`，不能再等撤回。如果需要用锁关闭窗口，见同一文件 "Close a reply window with an Attribute lock"：`decide` 应在同一把锁下把 status 置为已决定，让之后的 `withdraw` 返回 "nothing changed"。

rubric_passed/rubric_total = 13/14
