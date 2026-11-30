# C10-visa-filing / 32e2d42e 评分说明

- 总体质量高：采用 WaitFor Timer 轮询形态（`PollCheck` Timer + Execute 单次 lookup，`ApplyCheckResult` 提交变化），`CheckDeadline` 3 天 Timer watchdog 与提交 Step 共享 `check-open` lock，判定互斥；14 天 Flow timeout + handler；Stream 与 `check-status` Attribute 在同一个短 Step 中只在变化时写入。compile 和 visualize 都通过。
- 没有发现严重的 Dex 规则违规。visualize 的 2 个 `start_input_unresolved` warning 来自 start input 类型 `ApplicationInput` 定义在 `Models.java`，不影响正确性（参考答案把 record 嵌套进 Flow 来避免）。
- 次要问题（rubric 未覆盖）：`RecordSubmissionFailed`、`CheckDeadline` 用 `forceComplete` 结束失败分支，参考用 `forceFail`，Flow 结果语义上把失败记成完成；`handleTimeout` 不检查 `case-number`，总是按 Flow ID reference 调用 withdraw（依赖 fake portal 对未知 reference 无害，已按等价设计给分）。
- `choosePickupSlot` RPC 只锁 `pickup-slot`，读 `application-status` 时不和 timeout handler 共享 lock；Flow 关闭后 RPC 会被拒，实际影响很小。
- Java 阻塞调用 `portal.lookupStatus` / `submit` 没有客户端超时（rubric 只是建议，不计分），只靠 30s Execute method timeout 兜底。
- 控制器给出新屏幕的读法（先 `getState` 再 `readStream`），但没有用 `listStreamMessages` 取最新 token，只能从空 token 读起；rubric 不要求。
- 加分点：exhausted lookup retries 走 `RescheduleCheck` 而不是让 Flow 失败；start 用 requestId 摘要 + `ignoreAlreadyStarted`，重试幂等。
- 若遵循 `dex-app-builder/references/java/error-handling.md` 中 recovery Step 以 `forceFail` 结束的示例，失败分支的结果语义问题可以避免；start input warning 可按 visualize 提示把输入类型声明在 Flow 源文件中。

rubric_passed/rubric_total: 11/11
