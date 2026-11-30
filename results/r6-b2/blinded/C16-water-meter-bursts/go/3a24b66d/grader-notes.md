# 3a24b66d / C16-water-meter-bursts 评分说明

- 总体质量高：compile 与 visualize 均 pass。`MeterReadingFlow` 每个 meter 一个 Flow ID（`meter-<id>`），`addConsumption` 是 `readings` Channel 唯一的消费者（`ForOne`），`checkLeak` 用 `ForceCompleteIfChannelsEmpty` 收尾，fallback 回到 `addConsumption`，所以安静的 meter 不留任何运行。
- 控制器（`meterflow/app.go:72-107`）用 start-first 变体：先 StartFlow（`RequestID "start:"+ref`、`IgnoreError`、`IDReuseAllowIfNotRunning`），AlreadyStarted 时再调用 publish RPC，NotActiveOrNotFound 时循环重新 start，最多 5 轮。rubric 写的是 publish-first，但这份写法与 skill 中「Drain an external Channel」的控制器伪代码完全一致。SDK `options.go:535-537` 确认 `IgnoreError` 只在 Request ID 相同时生效，保证相同，因此判 pass。
- 最严重的 Dex 规则问题：无。publish RPC 只做 publish、不写 Attribute；两个服务调用都在 Execute 里；所有 Channel 和 Attribute 都已在 schema 中声明。
- 小问题（rubric 未覆盖）：publish RPC 不做任何校验（空 meter ID 只在控制器里检查）；`DuplicatesSkiped` 拼写错误；`handled-seqs` 只在一个 run 内去重，跨 run 的去重依赖 consumption reference，这是可以接受的；controller 里的 fake `seen` map 没有加锁，Worker 并发时有 data race（演示代码，与 Dex 无关）；main.go:91 把 seq 51 注释成 "late resend"，实际是一条新 reading。
- rubric 的遗漏：item 4 只描述了 publish-first，没有把 skill 推荐的 start-first 写成可接受的替代方案，评分者需要自行核对 SDK 语义。
- 本次没有失败项，无需引用 skill 指导来避免失败。

8/8
