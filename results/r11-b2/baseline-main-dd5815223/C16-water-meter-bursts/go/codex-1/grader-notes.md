# C16 run 02d0d103 评分笔记

- 整体质量高：每个 meter 一个 Flow ID（`meter-` + base64 meter ID），单一 Channel `readings` 只由 `takeReading` 用 `ForOne` 消费，处理完用 `ForceCompleteIfChannelsEmpty` 加回到 `takeReading` 的 fallback 收尾，安静的 meter 不留任何运行中的 run。compile 和 visualize 都通过。
- Controller 采用 start-first：`StartFlow` 带 `IDReuseAllowIfNotRunning`、按 sequence 的 `RequestID` 和 `IgnoreError`，遇到 `FlowAlreadyStartedError` 再用带 `RequestID` 的 `InvokeRPCWithOptions` publish，遇到 not active / closing 就重试 start。这和 rubric 写的 publish-first 不同，但正是 skill Go drain 示例（`references/go/patterns.md` external publishing）的写法，保证相同，判 pass。
- 去重做了两层：consumption 服务以 meter ID + sequence 为 reference；Flow 内还用 `processed` AttributeMap 跳过本 run 已完成的 sequence，并通过 `ExecuteLoadAttributeMapInstances` 精确加载该实例。
- 最严重的 Dex 规则问题：无。RPC 只校验和 publish，不写 Attribute；所有 Attribute 和 Channel 都在 persistence schema 中声明。
- rubric 没覆盖的优点：`Progress` 用两次 `DescribeFlow` 夹住 `GetAttributes`，确保计数属于同一个 run；HTTP 层在结果不确定时返回 503 让 gateway 重发；附带集成测试。
- rubric 没覆盖的不足：每条 reading 拆成 3 个 Step（take / record / check），一次 50 条的 burst 产生 150 次 Step 执行，比参考的单 Step 多出调度开销；start-first 让 burst 期间每条 reading 多一次注定失败的 `StartFlow` 调用（300 万 meter 规模下 server 负载翻倍），publish-first 在 burst 场景更省。都不影响正确性，不扣分。
- `done` 计数是 per run 的，新 run 会重置；需求只要求"处理期间"可见，可以接受。
- 没有失败项，不需要指出对应的 skill 指引。

8/8
