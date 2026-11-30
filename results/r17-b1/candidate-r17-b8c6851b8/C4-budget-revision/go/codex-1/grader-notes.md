# 9f4f9c1c C4-budget-revision 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过；调用了提供的 approval 和 spreadsheet 服务，没有写替身；services-summary 没有重复 apply，也没有一个业务键用多个引用。
- 设计不同于参考答案：没有用 token Channel，而是用唯一一条消费循环 `NextAdjustment` -> `OpenDraft` -> `ComputeFigures` -> `SaveSheet` -> `RecordOutcome` -> `NextAdjustment` 做互斥，循环持有的 approval-results 队列就是交接点。它只有一条链，所以互斥成立，并且 durable；汇总用 `Remaining` 计数代替 `ForN` join，因为只有这条链写报告，计数正确。第 2、5、7 项按等价方案判为通过。
- 最严重的问题（第 10 项）：所有 round 共用常量 Flow ID `regional-budget`（`revision/flow.go:13`），加上 `IDReuseAllowIfNotRunning`（`cmd/budgetctl/main.go:179-183`）。round 完成后用同一个 label 再 start 一次，会新起一个 run，把调整再 apply 一遍。SDK 文档写明"要防止关闭后再建 execution，用 `IDReuseDisallow`"。RequestID 只在 run 运行中去重。
- 时间预算做得好：check 和 compute 调用期间每 10 秒后台 heartbeat；method timeout 比文档里的上限长；重试次数有上限；调用传入 Dex ctx，可以取消。
- rubric 没覆盖的小风险：`NextAdjustment` 和 `RecordOutcome` 没有 `ExecuteFailure` 路由，用的是默认重试。它们只做 Channel 和 Attribute 操作，几乎不会失败；但万一重试耗尽，这条唯一的消费循环就断了，整个 round 会卡住或失败。token 方案下只影响一个分支。
- rubric 没覆盖的优点：校验了输入（部门不能重名、amount 必须有）；空列表直接完成；approval 失败也写进报告；controller 能在运行中读报告（`status`）。
- 能避免第 10 项失败的 skill 规则：每个业务实体或每个 round 用自己的 Flow ID，启动时用稳定的 RequestID 加 `IgnoreError`。不能重复执行的业务（这里是对共享余额 apply 调整）不要用 `IDReuseAllowIfNotRunning`。
- 14/15
