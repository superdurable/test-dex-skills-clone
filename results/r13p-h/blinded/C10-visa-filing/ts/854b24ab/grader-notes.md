# C10-visa-filing / 854b24ab 评分说明

- 总体：TypeScript 实现简洁，真实调用了提供的 portal 与 notifications 服务（services-log 无重复应用、无多 reference）。submit 用稳定 reference `visa-<applicationNumber>`、5 次重试加 `ExecuteFailure.proceedTo` 恢复 Step；轮询采用 WaitFor Timer 形态（Timer 等待、Execute 中单次查询并传 `cancellationSignal` 和 20s client timeout）；14 天用 Flow timeout + HANDLER，handler 撤案并通知旅客；controller 用 `waitForAttributeMatch` 等待状态变化。
- 最严重的 Dex 规则问题：3 天安全检查期限是 `SubmitApplication.execute` 里用 Worker 时钟 `Date.now()` 算出的 `deadlineMs`，放进 Step input（src/visa-flow.ts:56），只在某轮查询之后的 Execute 中比较（96）。没有从提交时起算的持久 Timer 或 deadline watchdog；一轮查询持续失败重试时，期限到了也不会记录 `check overdue`。rubric 第 4 项明确将其列为 fail。
- 次要问题：`CheckSecurity.waitFor` 用 `Date.now()` 计算 Timer 时长（83），依赖 Worker 时钟；skills 要求 waitFor 不依赖 `Date.now()` 这类非确定值。rubric 未单独计分。
- 次要问题：`SubmissionFailed`、`check overdue`、`expired` 都用 graceful/force complete 结束，没有按示例 `forceFail`；业务状态已记录，rubric 不计分。
- 次要问题：恢复 Step 和 timeout handler 重试时可能重复发送通知（服务不接受 key），与 Python 参考答案的取舍一致，可以接受。
- rubric 没覆盖的问题：每轮都会重写相同状态，这样做无害；pickup RPC 只锁 `pickup-slot`，与状态写入不共用锁，但因为没有 watchdog，不存在竞争。
- objective：compile pass；job.json 中 `dexcli visualize` 结果为 `error`（没有 diagnostics），按 fail 记录。
- 能避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md` 的 "Deadline watchdog"（Step 重新进入自身提交状态时，Step options 无法保持期限，要用 Join 分支加 Timer 竞争），以及 `core/step.md` 第 151-155 行（单次等待的期限用持久 Timer Condition，deadline 不放进 Step input）。
- 10/11
