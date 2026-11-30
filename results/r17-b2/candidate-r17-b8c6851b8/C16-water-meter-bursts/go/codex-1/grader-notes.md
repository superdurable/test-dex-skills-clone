# 531e831c / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 Flow ID（`water-meter-<sha256>`），单一 `readings` Channel 由 `nextReading` 用 `ForOne` 单点消费，处理完用 `ForceCompleteIfChannelsEmpty` 加回到 `nextReading` 的 fallback 收尾，安静的 meter 不留运行中的 run。
- 两个服务调用都在 Execute，拆成 `recordConsumption` -> `checkForLeaks` 两个 Step；consumption reference 为 `meterID:sequence`；mock 日志 189/189，无重复生效。
- controller 采用 start 优先：`IDReuseAllowIfNotRunning` + `start:<meter>:<seq>` RequestID + `IgnoreError`，`AlreadyStarted` 时转 RPC（带 `enqueue:` RequestID），RPC 报 NotActive/NotFound/Closing 时重新 start。与 rubric 的 RPC 优先顺序不同，但 SDK v1.45.17 确认 IgnoreError 只在 RequestID 匹配时生效，保证等价，判通过。代价是 burst 期间每个读数多一次失败的 StartFlow 调用。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：RPC 设为 `IsTransactional` 且带 RequestID 去重；服务重试预算耗尽后用 Timer Step 重进重试循环；SQLite receipts 作为外部存储跨 run 跳过已完成读数；在 RPC 里校验读数属于本 Flow ID。
- rubric 未覆盖的缺点：controller 用进程内 `tails` map 串行化同一 meter 的并发提交，多实例部署时无效（README 已说明单进程部署）；receipts 与 Worker 共用本地 SQLite，扩容时需换成共享存储；`checkForLeaks` 先读后写 `Completed`，依赖 Step 原子提交，正确但略绕；FlowID 用哈希后不便于运维按 meter 查找。
- 无失败项，无需对应 skill 指引。

8/8
