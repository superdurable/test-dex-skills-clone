# C10-visa-filing / ec562c7c 评分笔记

- 总体：质量中上。提交走 Execute，用稳定 reference，重试 5 次，有 `ExecuteFailure` 恢复路径。轮询用 WaitFor Timer 形态，Execute 里只做一次 lookup，状态没变化时走正常分支。拒签用 `gracefulComplete`，14 天限制用 Flow timeout 加 handler。controller 完整，编译和 visualize 都通过。
- 最严重的 Dex 规则问题（item 4）：3 天截止是用 Worker 时钟手算的。`Date.now()` 先作为 `submittedAtMs` 放进 input（`src/visa-flow.ts:70`），再存成 `checkDeadline`（`:84`），之后每一轮用 `Date.now()` 重新换算剩余时间（`:134`、`:145`）。整个 Flow 没有一个在提交时启动、之后一直有效的 watchdog Timer。
- 第二个问题（item 10）：`PollSecurityCheck` 持有 `applicationState` 锁去调 portal 的 `lookup`（`:128`、`:150`），而 RPC `selectPickupSlot` 拿的是同一把锁。真实环境里这个调用很慢时，pickup RPC 会遇到 lock conflict。
- 另一处冗余：每个 Step 都有 `deadlinePassed()`，按 Worker 时钟到 14 天就 `deadEnd()`，这等于和 Flow timeout 竞争。skills 说明 "Dex never closes a Flow because no Step is active"，所以 handler 仍然会运行，不影响结果，只是多余且违背 "deadline belongs to the Flow"。
- rubric 没覆盖的（不利）：overdue 之后流程继续 poll，之后的 approved 会把 `check overdue` 覆盖成 `awaiting pickup slot`（`:153`、`:181`）。业务上可以争论，参考答案在 overdue 时直接终止。
- rubric 没覆盖的（不利）：`PollSecurityCheck` 没有 failure route，lookup 持续报错、默认重试预算耗尽后，Flow 会在没有业务状态的情况下失败。另外 submit 的 `totalDurationMs: 120_000` 在调用较慢时，可能不到 5 次就截止。
- rubric 没覆盖的（有利）：没有用 Stream，而是用 revision Attribute 加 `checkChanges` 日志，配合 `waitForAttributeMatch`。每次变化都和状态在同一次提交里落盘，不会丢中间状态，比 Stream 更可靠。item 6 和 item 9 按等价机制判 pass。
- rubric 没覆盖的（有利）：撤回按提交 reference 做，没有 case number 时也能处理提交响应丢失的情况。所有通知都有稳定的 key。
- 可避免失败的 skill 指引（item 4）：`core/patterns.md` Polling 一节写明 "A hard deadline uses the Flow timeout or a watchdog Timer"，以及 "The Step code never computes a deadline, and neither the checkpoint nor the input carries one"。照做应该在提交时 `GoToMany` 一个 watchdog Step，等待 `AnyOf(Timer(3 days), check-finished Channel)`。
- 可避免失败的 skill 指引（item 10）：`core/patterns.md` 写明 "Do not hold an Execute lock for the whole wait... every RPC that needs it would fail. Commit locked results in a short following Step"。照做 lookup 应该在不持锁的 Step 里做，由一个持锁的短 Step 提交结果。另见 `core/attribute.md:49`。
- 9/11
