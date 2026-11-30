# f093fc32 / C10-visa-filing 评分笔记

- 总体：TypeScript 实现完整、清晰。提交在 Execute 中用 Flow ID 作 reference，5 次重试后经 `ExecuteFailure` 进入 `RecordSubmissionFailure` -> `NotifyStaff`；轮询用 WaitFor Timer 形态，每轮一次查询，传入 `cancellationSignal` 并加 10 s 客户端超时；状态写入 `application-state` Attribute 并递增 `state-revision`，controller 用 `waitForAttributeMatch` 等待变化；14 天 Flow timeout 用 Handler 策略，handler 记录 `expired`、按 case number 撤案并通知旅客。
- 客观检查：compile pass。harness 的 visualize 结果是 `error`，按模板枚举记为 fail。原因是工作区没有 `node_modules`，analyzer 找不到 typescript 包，属于环境问题；仅供参考：在 scratchpad 指定本机 typescript 包重跑一次，没有 diagnostics。
- 最严重的 Dex 规则问题（item 4）：3 天期限 `checkDeadline` 在提交成功时由 Worker 时钟 `Date.now()+3d` 算出并存进 Attribute，只在轮询 Execute 中比较，并把每轮 Timer 截到这个时间。没有独立的 3 天 Timer 或 deadline watchdog，所以某一轮 Execute 在退避或排队时，期限无法触发。skills `polling-and-timers.md` 明说 "Computing the next round's Timer from a stored deadline does not cover that retrying round"，"a deadline that the polling method computes from the Worker clock does not replace it"。不过该方案会吞掉查询错误，重试很少，实际风险不大。
- 其他观察（不计分）：`check overdue` 之后继续轮询，迟到的批准或拒绝会覆盖 overdue 状态，README 写明了这个业务假设。多个 Step 在 Execute 中用 `Date.now() >= expiresAt` 返回 `deadEnd()` 作为守卫，`expiresAt` 由 controller 时钟算出，与 Flow timeout 重复（skills 不鼓励手写重复的 deadline），但因为 DeadEnd 不会关闭 Flow，handler 仍能运行。
- 锁：`SubmitApplication` 和 `PollSecurityCheck` 持 `application-state` 锁跨外部调用，但这个锁只由 Step 和 timeout handler 共享；`selectPickup` RPC 不加锁，所以不会因锁竞争被拒绝。代价是 RPC 并发时可能重复 publish，`AwaitPickup` 的 `forOne` 只取第一条，影响不大。
- rubric 没覆盖的：撤案失败有 `RecordWithdrawalFailure` 兜底，`NotifyStaff` 失败也不会卡住流程，这两点是好的；`NotifyTraveler` 没有失败路由，重试耗尽后 Flow 失败，rubric 未评。通知服务不接受幂等键，代码仍发送 `idempotency-key` 头，无害。services-summary 显示没有重复 apply，也没有一个业务键用了多个 reference。
- 若遵循的 skill 指导：item 4 按 `dex-app-builder` 的 Deadline watchdog（`references/core/patterns/polling-and-timers.md#deadline-watchdog`）在提交成功后单独起一个等待 `AnyOf(Timer(3d), check-finished)` 的 Step，在共享锁下只在检查未结束时记录 `check overdue`，即可通过。

10/11
