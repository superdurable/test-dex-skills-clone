# C10-visa-filing / d408465d 评分笔记

- 整体质量较好：Java 实现调用了提供的 portal 和 notification 服务，没有自写 stand-in；提交用 Flow ID 作为 reference（日志里 `visa-A2` 五次 refused 后 applied，无重复生效），5 次重试后经 `onExecuteFailureProceedTo` 进入 `SubmissionFailed`；14 天 Flow timeout + HANDLER 策略，`handleTimeout` 撤回 case 并通知旅客；控制器用 `waitForAttributeMatch` 等 `revision` 变化。
- 轮询采用 WaitFor Timer 形态：WaitFor 只返回 Timer，Execute 做一次状态查询，变化写入 `check-status` 后 GoTo 自身；HTTP client 有 20s 请求超时，在 30s Execute method timeout 之内。
- 最严重的 Dex 规则问题（第 4 项失败）：3 天期限没有用独立的 deadline watchdog，而是每轮在 `AwaitSecurityCheck.waitFor` 里用 `System.currentTimeMillis()`（Worker 时钟）减去 Step 输入里携带的 `startedAtMillis` 重新算剩余时间、重新建 Timer。这正是 rubric 列出的 "deadline from the Worker clock carried in the input"，Worker 时钟偏差会直接改变业务期限。
- 次要问题（rubric 未覆盖）：轮询间隔上限 60s，3 天内约 4000+ 次 Step 执行，history 较大；`check-status` 初值写成非 portal 状态 `submitted`；`SubmissionFailed` 和超时处理重试时通知可能重复发送（通知服务无 key，可接受）；`startedAtMillis` 取自 SubmitApplication 的 first attempt，略早于实际提交成功时间。
- rubric 未覆盖的优点：`choosePickupSlot` 在 RPC 中校验状态，拒绝重复选择；初始 Attribute 在 start 时原子写入，超时处理能拿到 traveler。
- 若遵循 skill `core/patterns/polling-and-timers.md` 的指导（"neither the checkpoint nor the input carries one. Otherwise use the deadline watchdog"，以及 Step 因 re-enter 无法用 Step options 保持期限时使用 deadline watchdog：与轮询 Step 一起启动一个 `AnyOf(Timer(3 days), check-finished Channel)` 的 Step），第 4 项即可通过。

rubric_passed/rubric_total: 10/11
