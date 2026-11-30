# C16 / 48d208ce 评分说明

- 总体质量高：每个 meter 一个 Flow（`meter-<hash(meterId)>`），单一 Channel `readings` 只由 `AddConsumption` 用 `forOne()` 消费，两次服务调用都在 Execute（两个 Step 串联），`CheckForLeak` 用 `forceCompleteIfChannelsEmpty` 并回退到 `AddConsumption`，完成计数 Attribute 由 Step 写、Client 读。compile 与 visualize 均通过、无诊断。
- 控制器采用 start-first 变体：先 `startFlow`（`ALLOW_IF_NOT_RUNNING` + 由 reading 派生的 `requestId` + `ignoreAlreadyStarted`），`FlowAlreadyStartedError` 时调用 `enqueueReading`；RPC 遇到 not-running/closing 时重试整个循环从而启动新 run。已核对 SDK 1.45.16 `StartFlowOptions.ignoreAlreadyStarted` 文档：仅在 requestId 匹配时返回已有 run，不同 reading 仍抛 AlreadyStarted，因此不会丢 reading，与 RPC-first 等价，判定通过。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的点（好）：同一控制器内按 meter 串行化 admission，保证网关到达顺序；重试有上界且失败时抛出而不吞错误；RPC 也带 requestId。
- rubric 没覆盖的点（弱）：start-first 让突发中的每条 reading 都先多一次必然失败的 start 调用，开销比 RPC-first 大；完成计数只统计当前 run（README 已说明）；Flow ID 用哈希，运维按 meterId 查找时要先算哈希。
- 若要更贴近 skill：skill 的 Root Flow admission 推荐先 RPC、not-running 时再 start，可避免每条 reading 多一次 start 往返。
- 8/8
