# 491d0ef9 C10-visa-filing 评分笔记

- 整体质量高：编译与 `dexcli visualize` 均通过；提交、5 次重试与 `ExecuteFailure` 恢复、WaitFor Timer 形态的轮询、3 天 watchdog（`check-outcome` 锁与 `withCancelingSteps`）、拒签收口、取件 RPC + Channel、14 天 Flow timeout handler 都是正确的 Dex 设计。
- 最严重的问题（第 6 项失败）：完全没有用 Stream。实时视图靠 `waitForAttributeMatch(checkStatus, notEqualTo(last))`（`src/controller.ts:57-80`）。skills 的 Attribute match 是 watermark，"A wait may skip intermediate values"；断线重连的观看者无法像 `readStream` + resume token 那样补上错过的状态变化，不满足"每次变化都看得到"的保证。这里每次变化间隔至少 30 分钟，实际漏看的概率很低，所以这一项是从严判的。
- 轮询的单次调用由 30 s Execute method timeout 约束，并传了 `context.cancellationSignal`，符合要求。重试耗尽后回到 `ResumeCheckAfterLookupFailure` 继续轮询，不会因为重试预算耗尽而让申请失败，处理得好。
- rubric 没覆盖的缺点：`RecordExpiryFallback`（`src/flow.ts:165`）没有接到任何 `timeoutHandlerOptions.failure` 上（controller 启动时没传），是死代码（visualize 报 `unreachable_step`），README 却说 handler 失败时会走它。
- rubric 没覆盖的缺点：`VisaApplicationInput` 定义在 `services.ts`，visualize 报 `start_input_unresolved`，Dex Web 的启动表单用不了。
- rubric 没覆盖的优点：withdraw 按我方 reference 撤回，连提交还没拿到 case number 的情况也覆盖了；所有通知都带稳定的幂等 key。
- rubric 没覆盖的小问题：watchdog 和 handler 用 `gracefulComplete`/`forceComplete` 表示失败结局，不是 `forceFail`，这是可以接受的业务选择。
- 能避免失败的 skill 指导：core/patterns.md 的 "Responsive update > Stream"（展示增量进度用 Stream + resume token，Attribute 作为持久记录），以及 polling 一节的 "Write Stream frames only on status changes. Consumers recover from Attributes"。
- 10/11
