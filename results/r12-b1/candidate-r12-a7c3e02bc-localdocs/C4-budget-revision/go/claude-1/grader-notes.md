# 1b9132bc / C4-budget-revision 评分笔记

- 总体质量高：compile 与 `dexcli visualize` 均通过；Flow 结构清晰，每个阶段独立 Step、各自 `MaximumAttempts: 2`，三个阶段都有 `ExecuteFailure` 路由到 `recordApplyFailure`，report 同时作为 completion output 和 `round-report` Attribute。
- 设计与参考答案不同：没有用 skill 推荐的 Critical section token Channel，而是“检查结果 Channel + 单一 `applyNext` 消费链”（`revision/flow.go:151,221`）。整条 open->compute->save 链只有一份，结构上保证互斥，失败/withdrawn 都回到 `applyNext`，按评分规则 2 视为等价的正确 Dex 设计，相关条目（2、4、5、7、9、13）判 pass。
- join 用 `DoneCount` 计数而不是 `ForN` / Join：只有串行链写它，写入随 Step 结果一起提交，不会重复计数或竞争，判 pass。
- 最严重的 Dex 规则问题：无实质违规。小瑕疵：`applyNext`（相当于 handoff）没有 `ExecuteFailure` 路由，若其 Execute 因 SDK 错误一直失败会卡住整条链；skill 的 Critical section 规则要求“包括 handoff 在内的每个 section Step 都有释放路由”，按其精神补上更稳妥。
- 设计取舍：单链设计让检查失败的记录也经过 `applyNext` 串行处理，被拒的检查也要排队；对业务无影响但与 skill 推荐的模式不一致，rubric 也未扣分。
- rubric 未覆盖的优点：`stageKey` 用 `StepExecutionID` 作为 open/save 的幂等键，重试稳定；controller 用 `RequestID` + `AlreadyStarted.IgnoreError` 让重复启动幂等；check 失败（拒绝或耗尽重试）也会进入报告，保证报告覆盖每个部门。
- rubric 未覆盖的问题：失败或 withdrawn 后打开的 draft 不清理（README 已说明为假设）；`checkDepartment` 的 `HeartbeatTimeout` 设成 12h，等于没有心跳检测。
- 遵循 skill `core/patterns.md#critical-section`（token + 纯 handoff + 每个出口归还）可得到更标准的实现，并自然覆盖 handoff 的失败路由。

rubric_passed/rubric_total: 14/14
