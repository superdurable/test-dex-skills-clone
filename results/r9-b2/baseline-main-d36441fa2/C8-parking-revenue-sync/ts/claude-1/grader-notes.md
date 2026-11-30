# 15870d46 / C8-parking-revenue-sync 评分笔记

- 总体质量高。设计是一个 Flow 对应一个 agreement，Timer 等待用 `AnyOf(6h Timer, operator-commands)`。导出和下一次等待由同一个 `goToMany` 一起启动。导出失败走 `ExecuteFailure` 路由，经 `RecordFailedExport` 到 `AwaitOperatorDecision`，操作员的决定通过按 n 分 key 的 ChannelMap 送达。决定 RPC 带调用时的实例锁和 load，检查 failed 状态并改成 retrying/skipping 后再 publish，保证每次失败只接受一个决定。结束用 `gracefulComplete`。编译和 visualize 都通过。
- 没有发现严重的 Dex 规则违规。
- 小问题 1：如果 Timer 触发和操作员的 skip 同时满足，`ScheduleNextExport.execute` 让 Timer 优先（flow.ts:157）。这时 skip 被消费了却没有生效，导出照常执行，而 RPC 已经回复 accepted。参考答案让 skip 优先。窗口很窄，rubric 没有覆盖。
- 小问题 2：`OpenAgreement` 收到非法 totalExports 时抛出 `RangeError`（flow.ts:135），没有用 `forceFail`。默认重试策略会在 4 小时内反复重试，之后 Flow 才失败；controller 端的 `waitForAttributeMatch` 要等 30s 超时。按 skill 规则，确定性的输入错误应当直接失败，不应重试。
- 小问题 3：操作员 skip 一个失败的导出后，它那段窗口的收入不会再入账（README 写明是假设）。业务上可以接受，但值得向业务确认。
- rubric 漏掉的好做法：显式设了 `executeMethodTimeoutMs`/`heartbeatTimeoutMs` 为 2.5h，避免默认 1 分钟心跳超时打断 2 小时的导出；window 的截止时间在调度 Step 的 Execute 中确定并写进输入，重试时保持不变。
- rubric 漏掉的点：exportsDone 由 RPC 现算，不是计数器，所以不需要锁，按等价设计判通过；第 3 项用一个带值的 Channel 代替两个 Channel，同样按等价设计判通过。
- 对应的 skill 指引：Manual recovery 和 Control structures（"Several waiters for one event"）一节中关于同时满足多个条件时的优先级处理，可以避免小问题 1；用 `forceFail` 拒绝非法输入的规则可以避免小问题 2。

12/12
