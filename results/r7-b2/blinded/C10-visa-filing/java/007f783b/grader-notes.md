# 007f783b / C10-visa-filing 评分说明

- 整体质量：紧凑且基本正确。采用 Polling with WaitFor Timer 形态（10 分钟一轮），另起 `SecurityOverdue` 3 天 durable Timer 作为 watchdog；提交用申请号作 portal reference，5 次重试后经 `onExecuteFailureProceedTo` 记录 "submission failed"；14 天 Flow timeout + HANDLER 撤案、通知、记录 "expired"；Stream 只在状态变化时写，并与 Attribute 同一 Execute 提交。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题（第 2 项失败）：`Services.lookup(caseNumber)` 没有自己的 call timeout，`CheckSecurity` 也没设 StepOptions；轮询 loop 也没有 round number 和最大轮数（只靠 3 天 watchdog 收尾）。skills 的 Polling pattern 明确要求 "Call an external system without its own timeout" 为 Never，并要求 "Carry a round number in the input and stop at a maximum"。
- 第 4 项：没有用 lock，而是依赖 approval 的 `withCancelingSteps(SecurityOverdue.class)` 与 refused 的 `forceComplete`，Dex 丢弃被取消 Step 的后续结果，所以不会在结果已提交后记录 "check overdue"，判为等价方案通过。但边界竞争下 `notifyStaff` 可能已发出一次多余的通知（README 自己承认未做仲裁）。
- 第 8 项：撤案按 reference 进行而不是在无 case number 时跳过；因 portal 以 reference 识别提交，这能处理提交进行中的情况，判通过。
- rubric 没覆盖的问题：多个并发 Step（`CheckSecurity`、`SecurityOverdue`）对同一个 `Snapshot` Attribute 做无锁 read-modify-write，存在 lost update 的可能（影响较小）；所有状态挤在一个 `Snapshot` Attribute 里，包括 Flow 输入的副本。`handleTimeout` 依赖 controller 在 start 时写入的初始 Attribute，否则会抛异常。
- 好的方面：controller 用 requestId（输入哈希）+ `IdReusePolicy.DISALLOW`，RPC 先校验 "awaiting pickup" 状态，通知与撤案都带稳定 idempotency key，FDG 注释完整。
- 若遵循 `dex-app-builder/references/core/patterns.md` Polling with WaitFor Timer 一节（"Bound the loop..."、"Never: Call an external system without its own timeout"）以及 SKILL.md 中 "Give every external call its own timeout, shorter than the Step's method timeout"，可避免第 2 项失败。

rubric_passed/rubric_total = 10/11
