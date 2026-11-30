# C8 ac45a7d8 评分笔记

- 整体质量较好：一个长期 Flow，`Scheduler` 用 `AnyOf(Timer(6h), COMMANDS.for_one())` 并以 `go_to_many(Scheduler(n+1), ExportStep(n))` 保持节奏；booking reference `flow_id:export:n` 稳定；失败路由到 `FailedExport`，用按 export number 分键的 ChannelMap 等待决定；决定 RPC 在调用时传入 exact AttributeMap instance lock + load，检查 FAILED 并在同一 commit 内认领。单独的 `Finalizer` 计数分支加 `graceful_complete` 正确处理"最后一个 export 之后还有待决定的失败"。
- 最严重的 Dex 规则问题：`ExportStep` 的 `execute_method_timeout=2h`（等于默认值）、`heartbeat_timeout=2h`，而 booking 调用本身可静默长达 2 小时，再加上前面的 takings 读取，一次健康的慢 export 会被 method/heartbeat timeout 打断并重试（item 6 fail）。urllib client timeout 设为 2h-60s，也会切断一次合法的接近 2 小时的调用；同步 Python 无法观察 cancellation，有 client timeout 是好的，但值应大于 2 小时并与 Step 超时一致。
- 第二个失败：export 数量没有校验为正数（flow 和 controller 都没有），0 或负数会照样跑一次 export 后结束（item 1 fail）。
- rubric 未覆盖的点：用单个 COMMANDS Channel（值为 now/skip）和单个 DECISIONS ChannelMap（值为 retry/skip）代替两个 Channel，属等价设计，已按通过处理。`export_now`/`skip_next_export` 读取 `NEXT_TO_SCHEDULE` 时没有锁，与最后一次 Scheduler 并发时可能留下一条无人消费的命令，属 rubric 不计分的范围。`EXPORTS` 被多个 Step 写而没有声明 lock（visualize warning `lock_requirement_not_declared`），因按 export number 分键、同一 key 的写入是顺序的，实际无竞争。
- 好的方面：done count 从每个 export 的状态派生，无共享计数器的锁问题；服务日志显示 3 次 rejected 后 operator retry 成功 booking，没有重复 apply。
- 可避免失败的 skill 指引：StepOptions 文档"A silent external call must finish within heartbeat_timeout"以及默认 method timeout 两小时的说明（应设为大于 2 小时，例如 2.5h）；core/step 中对 start input 做业务校验的建议。

10/12
