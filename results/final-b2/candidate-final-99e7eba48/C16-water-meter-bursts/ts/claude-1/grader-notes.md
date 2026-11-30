# a7a1c1f9 (TypeScript) grader notes

- 整体质量好，结构与 b19c0a77 相同：每 meter 一个 Flow，`TakeNextReading` 唯一消费 `pendingReadings`，`AddConsumption` -> `CheckLeak`，失败进 `RecordFailedReading` 计数后继续，所有出口都是 `forceCompleteIfChannelsEmpty` 回到 `TakeNextReading`。
- Controller 正确：RPC 先行；not running 时 `ALLOW_IF_NOT_RUNNING` + reading 派生 requestId + `ignoreAlreadyStarted` 启动并带初始 Attributes；AlreadyStarted 重试 RPC；Closing 等待关闭再试；锁冲突有界退避。
- 最严重的 Dex 规则问题：RPC `acceptReading` 锁 `receivedCount`、写 `receivedCount` 和 `acceptedSequences`，而 `receivedCount` 被处理 Step 通过 `burstSummary` 读取。所有 RPC 抢同一单例锁，burst 并发会变成锁冲突重试。
- visualize 警告 `unreachable_step RecordFailedReading`：它只经由 `ExecuteFailure.proceedTo(new StepRef(...))` 到达，analyzer 没识别失败路由；属于工具诊断层面，rubric 不计分，可能值得另查 analyzer。
- item 7 失败 — `skill-gap`（偏弱）：规则写在 `dex-sdk/references/core/patterns.md:413`（Inbound event loop），但 "Drain an external Channel" 小节（patterns.md:500-516）没写"RPC 不写 Step 读取或加锁的 Attribute"，agent 照着 drain 模式加了 RPC 端去重和计数。
- rubric 未覆盖的优点：`received/handled/failed` 三个计数让运营同时看到进度和失败数。

7/8
