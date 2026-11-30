# e62224b7 / C4-budget-revision 评分说明

- 整体质量高：TypeScript 编译与 `dexcli visualize` 均通过；Flow `BudgetRound` 并行检查，Open/Compute/Save 三个独立 Step，各 2 次尝试并有 `ExecuteFailure` 失败路由；controller 用 `startFlow` + `waitForFlow`/`getAttributes`，带 requestId 与 `IdReusePolicy.DISALLOW`。
- 互斥没有用参考答案的 token Channel，而是“检查结果入队 Channel + 单一消费链”（`TakeCheckedAdjustment` -> ... -> `RecordAdjustment` -> `TakeCheckedAdjustment`）。整个 Flow 只有一条链执行受保护 Step，结构上不可能并发；失败与 withdrawn 都回到循环，不会卡住其他部门。按评分规则视为等价的正确 Dex 设计，item 2/4/5/13 据此判通过。
- 未发现严重 Dex 规则违例。WaitFor 只等 Channel；无取消；Attribute 只有消费链一个写者，没有竞争。
- 小问题（rubric 未覆盖）：handoff `TakeCheckedAdjustment` 与 `RecordAdjustment` 没有 `ExecuteFailure` 路由，但只在不变量被破坏时抛错，与参考答案中的 release Step 相同；`CheckDepartmentApproval` 的 heartbeatTimeoutMs 等于 12h 执行超时，等于没有心跳检测；一个长时间检查会占住 worker 的一个执行槽，部门数超过 `BUDGET_WORKER_SLOTS` 时可能饿死消费链（README 已提示要按部门数配置槽位）。
- 额外加分点（rubric 未覆盖）：审批被拒或审批重试耗尽也记为 failed 并带 null 时间戳；空轮次直接 completed；报告在运行中也可读。
- rubric 遗漏：没有为“单一消费者队列”这类合法替代写明判定，item 4/5/13 的措辞都绑定 token；建议补充为 acceptable alternative。
- 失败项：无，不需要引用 skill 指导（Critical section pattern 的“每个出口都放行”规则在本设计里以“每个出口都回到循环”的形式满足）。

rubric_passed/rubric_total: 14/14
