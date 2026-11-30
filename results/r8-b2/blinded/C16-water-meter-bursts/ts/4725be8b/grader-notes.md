# 4725be8b / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个 Flow（Flow ID = meterId），单 Channel `readings` 只由 `ReceiveReading` 以 `forOne()` 消费，`ProcessReading` 在 Execute 里先调 consumption 再调 leak check，处理完返回 `forceCompleteIfChannelsEmpty` 并 fallback 回 `ReceiveReading`，排空即结束。
- controller 与参考相反，采用 start-first：带 `requestId`（由 reading 派生）+ `ignoreAlreadyStarted` + `IdReusePolicy.ALLOW_IF_NOT_RUNNING` 启动；`FlowAlreadyStartedError` 时改调 publish RPC，RPC 报 not-active/closing 时再循环启动。按 SDK 1.45.16 `StartFlowOptions.ignoreAlreadyStarted` 注释，不同 requestId 仍抛 AlreadyStarted，所以语义等价，判通过。代价是 burst 期间每条 reading 多一次失败的 start 调用。
- 没有发现严重的 Dex 规则违反。publish RPC 只做 publish，Attribute 全部在 schema 中声明。
- 风险与 rubric 未覆盖之处：
  - `ProcessReading` 用 `executeRetry.maximumAttempts: 10` + `ExecuteFailure.proceedTo(RecordFailedReading)`，重试耗尽后放弃这条 reading，只计 failed-count。这与“每条 reading 都必须记入”有张力，属于业务取舍，rubric 未评分。
  - 设了 `heartbeatTimeoutMs` 却从不 `recordHeartbeat`，等于第二个 execute 超时，属于小问题。
  - controller 循环 5 次后返回 "unconfirmed"，没有退避，run 处于 closing 时可能很快耗尽次数，但不会静默丢失 reading。
  - `recent-sequences` 只在本 run 内去重，跨 run 的重复靠 consumption reference 兜底，可以接受。
  - `main.ts` demo 用 51 个并发提交后断言 `done: 50`；burst 中途如果 run 结束、新 run 开始，done-count 会重置，断言可能不稳定（不评分）。
- 遵循 skill 的 Root Flow admission 规则（稳定 Flow ID + 由请求派生的 Request ID + 显式 reuse policy）即可满足 item 4，本 run 已经做到。

rubric_passed/rubric_total = 8/8
