# C16 7a669b96 评分笔记

- 总体质量高：每个 meter 一个 Flow（`water-meter-<sha256>`），`BeginMeterRun` 处理 start input，`TakeReading` 用 `pending.forOne()` 唯一消费 Channel，`RecordConsumption` 与 `CheckForLeak` 两个 Step 依次在 Execute 中调用真实服务，`CheckForLeak` 用 `forceCompleteIfChannelsEmpty` 原子关闭，fallback 回到 `TakeReading`。
- Controller 采用 skill「Drain an external Channel」的 start-first 写法（`ALLOW_IF_NOT_RUNNING` + `requestId: start:<seq>` + `ignoreAlreadyStarted`，AlreadyStarted 时调 RPC，Closing/NotActive 时重试），与 rubric 的 RPC-first 写法保证相同，判为通过。已核对 SDK 1.45.16 `StartFlowOptions.ignoreAlreadyStarted` 只在 request ID 相同时生效，不会吞掉别的 reading。
- 没有严重的 Dex 规则违反。小问题：RPC 写了 `admitted-sequences` AttributeMap（每个 sequence 一个 key，没有 Step 读或锁它，所以不违反 item 7）。不过这偏离了 skill 说的「consuming Step 拥有全部状态」，也让 RPC 变成需要 load map instance 的事务型 RPC。
- 小问题：`admit` 遇到可重试错误时一直重试到 shutdown 才停，没有按 skill 的做法「重试几次后返回 unconfirmed」，HTTP 请求可能挂很久。Controller 在进程内存里按 meter 串行，README 说明了要单实例部署。
- rubric 没覆盖的优点：Execute 失败后进入 durable Timer 重试 Step（`RetryConsumption`/`RetryLeakCheck`），后续 reading 继续排在后面，顺序不乱；进度读取前后核对 `runId`，避免跨 run 读错；服务日志 161 次 apply，没有重复。
- rubric 没覆盖的风险：`hasReceipt` 只查最新 run，已被新 run 取代的旧 reading 重发时会再处理一次，靠 consumption reference 去重，item 5 允许这种情况。
- Objective：job.json 里 visualize 是 `error`，原因是工作区没有 `node_modules`（`typescript_analyzer_failed`），属于 harness 环境问题。我用 scratchpad 里已发布的 `typescript@5.9.3` 和 `@superdurable/dex@1.45.16` 设 `NODE_PATH` 重跑，结果 valid、无 diagnostics，所以记为 pass。
- 如果遵循 skill「Drain an external Channel」中「RPC 只做 validate 和 publish，不写 Attribute」以及「repeat a few times, then return unconfirmed」两条，上面两个小问题都能避免。

8/8
