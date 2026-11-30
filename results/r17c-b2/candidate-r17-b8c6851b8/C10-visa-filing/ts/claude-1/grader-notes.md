# C10 8eb334a9 评分说明

- 总体：TypeScript 方案结构清晰，真正调用了提供的 portal 和 notification 服务；提交用 Flow ID 派生的稳定 reference、5 次重试加 `ExecuteFailure.proceedTo` 恢复 Step；轮询用 WaitFor Timer 形态，每轮一次 lookup 在 Execute 中并传入 `cancellationSignal`；`check-status` Attribute 每轮提交，controller 用 `waitForAttributeMatch` 等变化；14 天 Flow timeout 用 HANDLER 策略，handler 撤回并通知旅客。compile 通过；`dexcli visualize` 在 job.json 中记录为 error（无 visualizeFiles），按 fail 记录。
- 最严重的 Dex 规则问题（第 4 项失败）：3 天截止时间是 `SubmitApplication` 用 Worker 时钟 `Date.now() + 3 天` 算出并放进 `PollInput`（`src/visa-application-flow.ts:71`），只在一次 lookup 之后的 Execute 里检查（:118）。没有持久的 3 天 Timer 或 watchdog；Step 在 backoff、重试或排队时无法记录 `check overdue`，且轮询间隔最长 10 分钟。
- 可避免该失败的 skill 指导：`dex-app-builder/references/core/patterns/polling-and-timers.md` 的 "Deadline watchdog" 一节明确说 Worker 时钟算出的 deadline 或轮数不能替代 watchdog，应让一个与轮询并行的 Step 用 `anyOf(Timer(3 days), 完成 Channel)` 竞速。
- rubric 没覆盖的问题（坏）：`PollSecurityCheck` 使用默认 `executeRetry`，portal 连续出错超过默认重试总时长时 Flow 会直接失败，没有业务状态；`handleTimeout` 在 phase 仍为 `submitting` 时会用同一 reference 重新提交以取得 case number（:191-195），若此前从未提交成功，这会在法定截止后新建一个申请再撤回，portal 拒绝时还会让 handler 抛错重试。
- rubric 没覆盖的问题（坏，轻微）：controller 的 `Promise.race` 两个 `waitForAttributeMatch`，胜出后另一个请求不取消，长时间挂起；`AwaitPickupSlot` 写 `pickupSlot` 不加锁，与 RPC 写同值，无实际影响。
- rubric 没覆盖的优点：状态 Attribute 每轮提交，fresh screen 直接读 Attribute；通知服务无去重这一点在 README 中如实说明；`services.ts` 所有调用同时绑定 cancellation 与 30s 客户端超时。
- 服务日志：`applied_more_than_once` 和 `several_references` 均为空；提交 5 次被拒后只通知一次 staff；超时路径实际调用了 `withdraw_case` 和 `notify_traveler`。

10/11
