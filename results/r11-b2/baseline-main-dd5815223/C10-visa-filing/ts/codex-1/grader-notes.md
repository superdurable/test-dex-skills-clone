# 40d3da6e / C10-visa-filing 评分说明

- 整体质量较高：编译与 `dexcli visualize` 均通过；Flow 拆分清晰（SubmitVisa -> RecordSubmission -> PollCheck/RecordCheck 循环 -> AwaitPickup），提交用 `context.flowId` 作稳定 reference、5 次重试加 `ExecuteFailure` 恢复路由，14 天 Flow timeout 用 HANDLER 策略并在 handler 中取消所有 Step、撤案、通知旅客。
- 最严重的 Dex 规则问题（item 4）：3 天截止没有独立的 watchdog Step，而是在每轮 `PollCheck.waitFor` 里用 `checkDueAt - Date.now()` 重新布置 Timer（`src/visa-flow.ts:129-138`），`checkDueAt` 来自提交时 Worker 时钟并经 `RecordSubmission` 的 input 传入（`:86,102`）。某轮 lookup 出错重试时截止 Timer 已经消费，无法按时记录 `check overdue`；skills `patterns.md` Polling with WaitFor Timer 一节明确写了"Computing the next round's Timer from a stored deadline does not cover that retrying round. Use a deadline watchdog"。若遵循 Deadline watchdog（与 PollCheck 一起 goToMany，WaitFor `Timer(3 days)`，与结果 Step 共用 Attribute lock）即可避免。
- rubric 未覆盖的问题：`PollCheck` 用默认重试（不限次数、4 小时总时长）且无 `executeFailure` 路由，portal 查询持续失败 4 小时后整个 Flow 会失败而没有业务状态；`Services.lookup` 没有接收 `AbortSignal`（fake 为同步函数，按 rubric 不扣分）；各 Step 用 Worker 的 `Date.now()` 与 `flowStartedAt` 比较做 `pastDeadline` 守卫后 `deadEnd()`，属冗余手写截止（Flow 不会因此关闭，handler 仍会运行，影响不大）。
- rubric 未覆盖的优点：撤案按稳定 reference 进行，覆盖了"提交已生效但尚未记录 case number"的情况；超时后进入 overdue 仍继续查询，并在之后可记录 approved/refused；controller 有 requestId、RPC 锁冲突重试、Flow 关闭后回读最终状态；`state-revision` Attribute 让 watcher 用 `greaterThan` 精确等待任一变化。
- 状态检查选择了 WaitFor Timer 形状（15 分钟间隔，lookup 在 Execute 中），符合 item 2/3；实时状态用 Attribute + `waitForAttributeMatch`，未使用 Stream，按 rubric 同等通过。
- 10/11
