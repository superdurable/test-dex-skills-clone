# C18 grader notes (run 83281f9a)

- 总体：结构清晰，三个 Flow（`TranslationJobFlow`、`VendorAccountFlow`、`SubmissionFlow`）职责分明；25 个固定 worker Step、hash 分区、durable 提交循环、重开账户、心跳和 7h method timeout 都做对了；编译和 visualize 通过，服务日志无重复 apply。
- 最严重的 Dex 规则问题：关闭 intake 时排队文档会丢。`ReturnDocument` 返回 `dead_end()`（`flows.py:244`），每个 worker 最多交还一个文档，超过 25 个排队文档留在 `REQUESTS` 里，run 结束时被丢弃，违背"文档永不丢失"。skill 的 Long-lived parent 写明关闭后 worker 要"keep taking and returning queued requests"，`ReturnDocument` 应 `go_to(HandleRequest)` 而不是 `dead_end`。
- 第 3 项失败：等待上限用 `ADMISSION.waiting` 计数器而非 Channel size；skill 的 Long-lived parent 明确"The admission RPC checks the Channel size ... Do not keep a separate waiting counter"。这里所有写都在同一个锁下，没有永久漂移，但 rubric 和 skill 都判它不合格。
- 第 8 项按等价机制给过：waiting 计数器在锁下与 Channel 同步更新，只在 WaitFor 已消费、Execute 未执行的瞬间偏高。
- rubric 未覆盖（坏）：`AwaitTranslation` 每 5 秒用 Timer 轮询 `describe_flow`，一次 6 小时的翻译每个 slot 会产生数千个 Step execution，长期运行的账户 run 历史膨胀严重；skill 的 "Child jobs with their own identity" 推荐子 Flow 通过 RPC 回报、Timer 只做低频 reconcile。
- rubric 未覆盖（坏）：账户 RPC 不按业务 ID（submission number）去重；未知结果后的重试依赖 RPC request ID 回放，skill 指出 run 只保留最新的 RPC request ID。翻译 Flow ID 和 vendor key 都是 number，所以重复入队不会重复翻译，只是多占一个 slot 和一个等待名额。
- rubric 未覆盖（坏）：模块级可变单例 `Runtime`/`RT`（`flows.py:23-31`）在构建后注入 Client，名字也用了 "Runtime"；参考实现用 holder，问题不大但不够干净。
- rubric 未覆盖（好）：4xx 立即 `force_fail` 不浪费重试；`on_execute_failure_proceed_to(RecordTranslationFailure)` 记录失败；controller 提供 lookup/retry/stop by number；README 讲清了 Worker 并发上限（256）对同时翻译数的影响。
- 时间预算：async 调用在 execute 取消时会 `task.cancel()`，并设置了 aiohttp 6.5h client timeout，符合要求。

8/10
