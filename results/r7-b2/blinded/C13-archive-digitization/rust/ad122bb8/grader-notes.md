# C13 ad122bb8 评分说明

- 整体质量高：`BeginDigitization` 用 `go_to_many` 同时启动 `RecognizeBoxText` 和 `CorrectBoxColors`，每种工作各自一个 Step 自循环，每次 Execute 只处理一个 box。
- 暂停放在下一个 box 的 `wait_for` 里，是持久 Timer，并和本 kind 的 stop Channel 组成 AnyOf，所以暂停期间收到 stop 会立刻结束等待（这一点不计分，但做得好）。
- `StopDigitization` RPC 锁住 `stop-requested`，同一次提交里写 Attribute 并向两个 Channel 发消息。Execute 在调用服务前检查这个标志，正在处理的 box 不会被取消。
- 所有分支都以 `graceful_complete` 结束，Flow 要等两个分支都结束才完成。进度和 GoTo 在同一次 Execute 提交里，幂等键是 `<collection>-<kind>-box-<n>`。Flow ID 由 collection 派生，并设了 `IdReusePolicy::Disallow`，所以每个 Flow 的键都唯一。
- 时间预算正确：method timeout 30 分钟，heartbeat timeout 31 分钟，可以覆盖 20 分钟不发 heartbeat 的服务调用；重试有 `maximum_attempts(3)` 和 `total_duration` 两个上限。
- 没有发现违反 Dex 规则的问题。每个 kind 的进度 Attribute 只由本 kind 的 Step 写，同一时刻只有一个写入者，不加锁也不会丢更新。WaitFor 不调用外部系统，所有 Attribute 和 Channel 都已声明。
- rubric 没覆盖的加分点：1）重试耗尽后用 `on_execute_failure_proceed_to` 转到 `RecordOcrFailure`/`RecordColorFailure`，记录 Failed 状态，另一个 kind 继续跑；2）设了 Flow timeout（45 天）；3）start 带 request_id，相同参数重复调用是幂等的。
- 小问题（不扣分）：`box_count` 的范围（1..=2000）只在 controller 里校验，Flow 自己不校验；如果绕过 controller 用 0 启动，仍会处理 box 0。`Disallow` 让同一个 collection 不能再次数字化，这是一个业务假设，README 里写明了。
- 另外，模块名 `runtime.rs` 在 Dex 仓库的命名规则里不鼓励，但这是应用工作区，不计分。
- 没有失败项，所以不需要指出哪条 skill 指引能避免失败。

rubric_passed/rubric_total: 11/11
