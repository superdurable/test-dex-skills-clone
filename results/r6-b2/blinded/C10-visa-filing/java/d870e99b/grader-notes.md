# d870e99b / C10-visa-filing 评分说明

- 总体质量：高。编译与 `dexcli visualize` 均通过。结构与参考设计一致：幂等提交 + 5 次重试 + `ExecuteFailure` 恢复 Step；`PollCheck` 在一次 Execute 内轮询、心跳、变化即交给短 Step `RecordCheck` 提交 `check-status` 并写 Stream；`CheckDeadline` 用 3 天 Timer + 共享 `check-status` 锁做看门狗，批准时 `withCancelingSteps` 取消；14 天 Flow timeout + `handleTimeout`；Controller 读 Attribute 和 `readStream`。
- 最严重的 Dex 规则问题：轮询中的外部调用 `lookupCheck(number)`（`VisaApplication.java:31,62`）没有自己的短超时，只在 `:29` 注释里说生产实现要有界；README 还声称"short bounded lookups"，与代码不符。skills 明确禁止"external call without its own timeout"，因此 rubric 第 2 项不通过。
- rubric 未覆盖的问题（扣分外）：`PollCheck` 的重试只有 5 次（`:58`），耗尽后走 `RecordPollingFailure` 以"check lookup failed"结束整个申请，短暂的门户故障就能决定业务结果，这不是需求里的结局；参考设计用无限次重试加 3 天总时长，由看门狗来决定结局。`SubmitApplication` 设置了 30 s `heartbeatTimeout` 但从不心跳，好在它与 30 s 方法超时相同，影响不大。
- rubric 未覆盖的优点：Stream 与 Attribute 在同一个短 Step 里一起提交，重试不会重复发 Stream；`handleTimeout` 在没有 case number 时也按 reference 撤回，覆盖了提交结果不确定的情况；Controller 用 `requestId` 和 `IdReusePolicy.DISALLOW` 启动；RPC 在锁内校验 `awaiting pickup`。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 Polling 模式（每一轮都带自己超时调用 provider，`interval + call timeout <= HeartbeatTimeout - 10s`），以及 `references/core/step.md:155,168`（外部调用的硬截止时间来自它自己的超时）。
- rubric_passed/rubric_total: 10/11
