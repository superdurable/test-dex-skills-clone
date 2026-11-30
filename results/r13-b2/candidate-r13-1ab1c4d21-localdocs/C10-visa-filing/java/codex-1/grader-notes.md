# dbd20160 / C10-visa-filing 评分说明

- 总体：质量高。Java 1.45.2，compile 和 visualize 都通过。设计采用 WaitFor Timer 轮询形态（PollSecurityCheck 只等 Timer，Execute 做一次 check_status 查询，失败走正常 GoTo 分支），短 Step RecordCheckStatus 在 status 锁下提交 check-status。另有独立 EscalateOverdue Step，从提交时起等待 3 天 Timer，与结果提交互斥。14 天 Flow timeout 用 HANDLER，handler 带 status/case-number 锁，记录 expired、撤销案件、通知旅客。
- 最严重的 Dex 规则问题：无。没有在 WaitFor 中调用外部系统；RPC 用到的锁不跨外部调用。
- 与参考不同但等价的设计：pickup 用 RPC 直接返回 StepMovement(FinishPickup)，不用 Channel，原子且无竞争，判通过；controller 用一个 revision Attribute 做 waitForAttributeMatch，等价于 Attribute match。
- rubric 没覆盖的问题（负面）：每轮轮询（默认 1 分钟）即使状态没变也会经过 RecordCheckStatus，而且 check overdue 之后轮询一直持续到 14 天，单个 run 最多约 4 万个 Step，history 增长明显。未变化时 PollSecurityCheck 可以直接 GoTo 自己，overdue 后也可以停止轮询或拉长间隔。
- rubric 没覆盖的问题（中性）：CHECK_OVERDUE 不是终态，之后晚到的 approved 仍会进入 awaiting pickup slot。业务上可以接受，但和参考的 ForceFail 不同，需求方应当确认。
- rubric 没覆盖的问题（中性）：3 天截止时间取自 Worker 时钟（Instant.now()），存进 check-deadline Attribute，Timer 由它推算，只有很小的时钟偏差风险。各 Step 的 pastApplicationDeadline 守卫也用 Worker 时钟，只作辅助，不承担截止职责。
- 正面：HTTP client 设了 8s 请求超时（Java 阻塞 I/O，没有用 cancellation），符合建议。submit 用申请号作 reference，services-summary 里没有重复生效，也没有一个业务键对应多个 reference。日志显示 5 次 refused 之后通知了 staff。
- 通知服务不接受幂等键，代码发的 Idempotency-Key 头不起作用，recovery 重试时可能重复通知。rubric 接受这一点。
- 可借鉴的 skill 指引：Polling 页面关于“只在状态变化时提交”的建议，可以减少无变化轮次的 Step 数。
- 结果：11/11
