# C10-visa-filing / 50666870 评分说明

- 整体质量较高：提交用自选 reference + 5 次重试 + ExecuteFailure 恢复 Step；轮询 Step 只在状态变化时写 Stream，再由短 Step `RecordCheckStatus` 在 `check-status` 锁下提交每次变化；3 天看门狗 Timer 与结果记录 Step 共享锁；14 天 Flow timeout + `handleTimeout`；controller 完整（start、RPC、getAttributes、readStream + resume token）。
- 最严重的 Dex 规则问题：轮询中的 `portal.lookupCheckStatus(caseNumber)` 没有自己的调用超时（`ConsulatePortal.java:8`、`VisaApplicationFlow.java:158`），违反 Polling pattern 的 "Never: Call an external system without its own timeout"；挂住的调用只能靠 heartbeat timeout 结束 attempt。
- 第二个问题：heartbeat 记录的是已提交状态，从不读 `getLastHeartbeatValue`；Java `Stream.write` 是立即写入，Stream 写入后、decision 提交前 attempt 失败时，重试会重复同一条 Stream 消息。
- rubric 未覆盖的风险：`AwaitSecurityCheck` 只有 `maximumAttempts(3)` 且没有 ExecuteFailure route（`:145-150`）；连续 3 次 heartbeat 超时（例如门户挂起）会让 Step 失败而没有业务状态，skill 的 Polling skeleton 要求 `execute failure route`。
- rubric 未覆盖的优点：恢复 Step 在 attempt 已开始时按 reference 幂等撤回可能已建的 case；RPC 校验已批准且只接受一次；所有通知都带稳定幂等 key。
- 看门狗只等 Timer、用 `withCancelingSteps` 在批准时取消，而不是 `AnyOf(Timer, Channel)`；配合共享锁和执行时状态检查，保证等价，判通过。
- 第 8 项未显式设置 `FlowTimeoutPolicy.HANDLER`，但 SDK 1.45.2 默认策略在 Flow 重写 `handleTimeout` 时调用它，判通过。
- 可避免失败的 skill 指导：`dex-app-builder/references/core/patterns.md` Polling 一节（`getStatus(jobId, timeout = short)`、`lastReported = context.lastHeartbeatValue()`、`interval + call timeout <= heartbeat timeout - 10 s`、`execute failure route = RecordJobWaitFailure`）；`core/step.md:168`。
- visualize 有 2 个 `start_input_unresolved` 警告（start input 类型定义在单独文件），不影响评分。

9/11
