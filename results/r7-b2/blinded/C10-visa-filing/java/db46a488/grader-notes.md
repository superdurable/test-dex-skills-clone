# C10-visa-filing / db46a488 评分笔记

- 总体：Java 实现结构清晰，compile 和 visualize 通过（2 个 start_input_unresolved warning）。提交重试与 ExecuteFailure 恢复、拒签收尾、取件 Channel、14 天 Flow timeout handler（有 case number 才撤回）都正确。
- 轮询用 WaitFor Timer 形状（30 分钟间隔，第 0 轮 skipImmediately），"not ready" 是正常 goTo，WaitFor 只声明 Timer，变化与已提交的 check-status 比较，这部分正确。
- 最严重的 Dex 规则问题：3 天上限用轮数 `LAST_CHECK_ROUND = 144`（VisaApplicationFlow.java:36、:222）代替时间。skills core/patterns.md Polling 明确写着轮数限制的是检查次数而不是经过时间，硬截止要用 watchdog Timer。查询失败走 RecoverSecurityCheckLookup 时每轮还可能多花最多 10 分钟重试，"check overdue" 会晚于 3 天。
- 实时状态没用 Stream，用了 revision Attribute 加 `waitForAttributeMatch`。skills 的 Responsive update 一节写明 revision 只是 watermark，可能跳过中间值；需求要求看到每次变化，应该用 Stream 加 resume token，同时用 Attribute 支持之后打开的页面（第 6、9 项失败）。
- 状态查询 `ConsulatePortal.lookupStatus` 没有自己的调用超时，只靠 30 s executeMethodTimeout；违反 Polling 的 "Never: call an external system without its own timeout"（第 2 项失败）。
- rubric 没覆盖的问题：NotifyStaffAndClose 没有 failure route，通知连续失败 5 次时 Flow 直接失败，但业务状态已经记下，影响小。`application` Attribute 在启动时写入，handleTimeout 读它，正确。
- 好的方面：record() 只在变化时递增 revision；RPC 带锁检查重复选择；通知都带稳定的 key，可以去重。
- 按 skill 指引可以避免的失败：第 4 项按 Polling "A hard deadline uses the Flow timeout or a watchdog Timer"，加一个与轮询同时启动的 AnyOf(Timer(3d), Channel) watchdog，并和记录结果的 Step 共用锁；第 6、9 项按 Responsive update 的 Stream 一节写 Stream 并用 readStream；第 2 项给每次 lookup 传短超时。
- rubric_passed/rubric_total = 7/11
