# C16 d24f5bce 评分笔记

- 整体质量高：每个 meter 一个 Flow（`meter-<id>`），单一 Channel `reading-queue` 只由 `TakeReading` 以 `forOne` 消费；两个服务调用拆为 `AddConsumption` → `CheckLeak` 两个 Step，都在 Execute 中，带重试和 `ExecuteFailure.proceedTo(ParkFailedReading)`。
- 结束方式正确：`CheckLeak` 和 `ParkFailedReading` 都用 `forceCompleteIfChannelsEmpty(..., readingQueue)` 并回退到 `TakeReading`，没有 Timer，也没有代码里先查 Channel 大小再结束的竞态。
- 控制器用 skill `patterns.md` 记载的 start-first 写法（`ALLOW_IF_NOT_RUNNING` + 每条 reading 的 `requestId` + `ignoreAlreadyStarted`，`FlowAlreadyStartedError` 时发 RPC，`FlowNotActiveOrNotFoundError` 时重新 start），与 rubric 的 RPC-first 保证相同，判通过。
- 没有发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：RPC 只靠 codec decode 校验字段类型，没有业务校验（如空 meterId、负 volume）；visualize 有两个 warning：`start_input_unresolved`（`Reading` 定义在 `services.ts`）和 `unreachable_step`（`ParkFailedReading` 只经 failure policy 到达，分析器未识别）。
- 小问题：发 RPC 前若 Flow 正在关闭可能得到 `FlowClosingError`，未处理（参考答案同样未处理）；demo 用 `Promise.all` 并发提交 50 条，不体现同一 meter 的到达顺序，但 rubric 不要求并发顺序。
- 加分点（rubric 未覆盖）：RPC 调用带每条 reading 的 `requestId`；`failed-count` 让操作员看到重试耗尽的 reading；README 写明计数按 run 归零的假设。
- 若把 `Reading` 类型放在 Flow 文件里（skill 关于 start 输入类型可解析的建议），可消除 `start_input_unresolved` warning。

8/8
