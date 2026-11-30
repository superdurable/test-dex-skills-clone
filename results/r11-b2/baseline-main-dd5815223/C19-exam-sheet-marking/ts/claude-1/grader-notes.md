# C19 / 24f33614 评分笔记

- 总体：质量高。session 是一个 Flow，10 个固定 worker 槽位用 `forOne` 取单、按 grading number 启动顶层 `GradeSheetFlow`，再用 report ChannelMap + reconcile Timer 持久等待（与 skill `flow.md` 的 AwaitChildJob 模式一致）。admission RPC、取单、记结果共用 `sessionEnded` 锁，2,000 上限是硬上限；两个 shard 应对每 Channel 1,000 条的限制；空首批用 `sessionOpened` 门控，不丢单。compile/visualize 均通过（仅 warning）。
- 最主要的偏离（不影响评分）：没有用 `ForceCompleteIfChannelsEmpty`，也没用 Channel size，而是自建 `waiting-count` Attribute，在同一把锁下维护并据此结束 session。skill `patterns.md`（Long-lived parent）写明 "Do not keep a separate waiting counter"、"Use the atomic complete-if-Channels-empty decision"。本实现所有增减都在同一锁下、与 publish 同一 commit，保证等价，所以第 5、7 项判通过；但它多了一份要靠纪律维护的冗余状态。
- 控制器问题：`sendSheets` 的 `burstId` 被用作 RPC requestId（`src/app.ts:120`）。站点在 "full"/"partial" 后用同一 `burstId` 重发时，locking RPC 会返回记录下来的拒绝结果（skill `rpc.md` 第 93 行：业务重试要用新的 request ID），README 所说的 "resend is safe" 只在未知结果重试时成立。demo 未传 `burstId`，未触发。
- 小风险：`openSession` 的 requestId 拼接了首批全部 sheetId（`src/app.ts:91`），2,000 张时 ID 很长，是否超出 Server 限制未验证。`StartGrading` 若在 startFlow 已生效但重试耗尽后走 `ExecuteFailure` 到 `RecordOutcome`，槽位会提前释放，理论上可短暂超过 10 个并发（极端边界）。
- rubric 漏掉的点：没有检查 RPC request ID 在拒绝后重试的语义；没有检查 Step 内通过 Client 回调 session RPC 的错误处理（本实现对 FlowNotActive/FlowClosing 做了正确吞掉）。
- 若遵循 skill：`patterns.md` Long-lived parent / Short-lived parent 骨架（Channel size + `forceCompleteIfChannelsEmpty`）可去掉冗余计数器；`rpc.md` request ID 一节可避免 burstId 重发被记录拒绝的问题。

rubric_passed/rubric_total: 9/9
