# C18-translation-accounts / 88c1dc9a 评分笔记

- 总体质量高：几乎逐条照 skills `patterns.md` 的 Long-lived parent 骨架实现（25 个固定 worker、`intake-closed` 锁同时覆盖 admission RPC、close RPC 和 `TakeRequest` 的 Execute、`AnyOf(WAITING.for_one(), graceful_completion_requested())`、`ReturnRequest` 交还文档、`CloseIntake` 用 `graceful_complete`）。compile 和 visualize 都通过，只有 start-form warning。
- 翻译任务用顶层 `TranslationJobFlow`，Flow ID = 提交号，`DISALLOW` 复用，vendor 幂等键 = 提交号。这样就绕开了 SubFlow ID 在账户新 run 里被复用的陷阱（item 7）。等待用 `JOB_DONE` ChannelMap 加 10 分钟的 reconcile Timer，Flow 被停止或超时后不会一直占着 slot。
- 提交 Flow 被拒绝时用 Timer 自循环（`go_to(OfferToAccount)`），不是返回 error 让 retry policy 退避。这个循环没有次数上限，而且是 durable 的，与参考答案保证相同，判 pass。
- 最严重的 Dex 规则问题（rubric 没覆盖）：长期运行的账户 Flow 里，`StartTranslation`、`AwaitTranslation`、`ReturnRequest` 都设了 `RetryPolicy(maximum_attempts=10)`，却没有配 execute failure route。按 skills `step.md` 的规则，Execute 重试耗尽默认会让整个 Flow 失败。因此 Dex Client 调用短暂不可用时，可能让整个账户 run 失败，25 个 slot 和 Channel 里排队的文档都卡在失败的 run 里，不会被交还。skills `step.md` 有对应条目（"After Execute retries are exhausted: fail the Flow (default), or proceed to a registered recovery Step"）和 `patterns.md` 的 "Route exhausted retries with the execute failure route"，照做就能避免。
- 次要问题：被拒绝期间提交 Flow 每 15 秒新增一次 Step execution，账户长时间满载时 history 会一直增长。重复入队的文档会让一个 slot 最多空等 10 分钟（等 reconcile），但不会重复调用 vendor。
- rubric 没覆盖的优点：`controller` 提供了按翻译号查询和停止的操作；README 写清了假设和本地验证范围（540 份文档，同时翻译不超过 25 份；关闭后交还文档并重新打开账户）。
- rubric 没覆盖的缺陷：上面说的重试耗尽会让长期运行的 Flow 失败；没有提供按翻译号重试（retry）的 controller 操作（不计分项）。

9/9
