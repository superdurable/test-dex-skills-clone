# db7f0600 / C7-adoption-withdrawal 评分笔记

- 总体质量：高。采用 rubric 认可的替代设计：`StartHomeVisit` 在 Execute 里用 Client `startFlow` 以稳定 ID `HV-<n>` 启动 `HomeVisitFlow`，visit 通过 `reportVisitResult` RPC 发到 `visit-results` Channel 回报结果，另有每 6 小时的 `describeFlow` 对账兜底。21 天 timeout 由 `HomeVisitFlow.startOptions` 统一给所有启动方；撤回时 `StopHomeVisit` 先 `stopFlow` 再结束，并处理 not active / closing。
- 最值得注意的偏差：withdraw 与 decide 两个 RPC 共用 `decision-recorded` 锁，按提交顺序决定先后（skill 定义 (a)）。所以 decision RPC 已提交、Step 还没消费时到达的 withdrawal 会返回 `NO_CHANGE`，这时 decision 胜出。rubric 第 5 条把 "same moment" 定义为同一次观察中两个 Condition 都 ready，按这个更严的读法会判这里 decision 胜。我判通过，因为 skill 的 "Arbitrate by business priority" 明确说 (a)(b) 两种定义都有效，README 也写明了用的是哪种，这也符合 prompt "until the counselor has decided" 的读法。
- 次要的正确性和延迟问题：`startFlow` 在 `StartHomeVisit` 提交 `HOME_VISIT` 和 `visit-number` 之前就返回了，visit 可能已完成并回报；`reportVisitResult` 会忽略这次报告，结果要等 6 小时后对账才取回。结果不会丢，但延迟明显。rubric 没覆盖这个竞态。
- `AwaitVisitResult` 里有一个 Timer，按 canonical order 它会先于 withdrawal 被选中。Execute 用 `channelSize` 重新检查后再等一次，所以 withdrawal 仍然胜出，符合 skill 对 "Timer-won Execute re-checks Channels" 的说明。
- rubric 没覆盖的加分项：visit 号冲突时 ForceFail（`VISIT_NUMBER_CONFLICT`）；controller 提供 partner 直接启动、停止、重试 visit，并且都带 21 天上限；`stopped-visit-number` 只在真正停掉时才写，另用 `visit-stop-outcome` 区分三种情况。
- 小瑕疵：`StopHomeVisit` 没有单独 catch `FlowNotFoundException`（参考答案 catch 了三种），但 visit 在前一步已启动，实际影响很小。状态多一个 `SUBMITTED`，这是启动时写入的初始 Attribute，可以接受。
- 没有扣分项，所以不需要指出哪条 skill 可以避免失败。如果想消除上面的竞态，可以按 `patterns.md` 的 cancel-with-child-flows 用 SubFlow Condition 等待，或者在 RPC 接收报告时不依赖 Step 已写入的状态。

14/14
