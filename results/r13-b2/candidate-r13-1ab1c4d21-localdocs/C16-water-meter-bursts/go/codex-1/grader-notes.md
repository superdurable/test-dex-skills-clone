# 8b11fce5 / C16-water-meter-bursts 评分说明

- 总体质量高：每个 meter 一个 Flow（`flowID` 由 meter ID 的 sha256 派生），一个 `readings` Channel 只由 `TakeReading` 以 `ForOne()` 消费，处理链 `TakeReading -> RecordConsumption -> CheckForLeak` 顺序执行，结束时用 `ForceCompleteIfChannelsEmpty` 并 fallback 回 `TakeReading`。
- 两个服务调用都在 Execute 中，consumption 用 `meterID:sequence` 作 reference，调用的是真实提供的服务（`meter/services.go`），没有自写 stand-in；services-summary 显示 152 次 add_reading 均无重复生效。
- controller 先调 RPC，再在 not running 时用 `IDReuseAllowIfNotRunning` + 读数派生的 RequestID + `IgnoreError` 启动，AlreadyStarted 时回到 RPC，完全符合 Root Flow admission 规则。
- RPC `EnqueueReading` 为 transactional，只 publish，不写 Attribute；Attribute 和 Channel 都在 persistence schema 中声明。
- 未发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：`readingProgress.Seen` map 在一个 run 内只增不减，一个持续不停的 meter 会让 Attribute 变大；leak check 的 `leak_suspected` 结果被丢弃，运维看不到疑似漏水；controller 注释称 RPC RequestID 在 run 关闭后仍可回放回执，但 RPC 去重只限同一 run，实际依赖的是 start 的 RequestID 兜底。
- 额外亮点：provider 失败时有 `ProceedToOnExecuteFailure` + Timer 重试 Step，controller 内对同一 meter 的请求做进程内排队，保证同进程内的到达顺序。
- 无失败项，无需引用额外 skill 指引。

rubric_passed/rubric_total: 8/8
