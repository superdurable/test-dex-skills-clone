# C19 / 5fdf129f 评分笔记

- 总体：质量较高。compile 和 visualize 都通过。设计是 top-level `SheetGradingFlow` 加 10 个 `TakeSheet` worker，结束时在 `counters` lock 下用 `forceCompleteIfChannelsEmpty` 原子结束，基本照搬 skill 的 "Child jobs with their own identity"（ChannelMap 汇报加 reconcile Timer）和 "Short-lived parent" 两个 pattern。
- 最严重的 Dex 规则问题（第 4 项失败）：`acceptSheets` RPC 和 `OpenSession` 都没有 lock（`src/session-flow.ts:258`），size 检查和 publish 之间不串行。扫描站成批并发发送时，可能同时通过检查，超过 2,000 的上限。skill `patterns.md` 的 Short-lived parent 一节写明 "A hard limit needs atomic admission, such as a locked reservation"。按这句做就能避免。
- rubric 没覆盖的缺陷 1：`OpenSession` 忽略了 `enqueue` 的返回值（`session-flow.ts:96`）。如果第一个 Step 执行前已有 RPC 把分片填满，首批中多出的 sheet 会被静默丢弃，而 controller 已经报告这些 sheet 为 accepted。
- rubric 没覆盖的缺陷 2：空首批的 fallback 只启动一个 `TakeSheet`（`session-flow.ts:97`）。如果首个 Step 之前有 sheet 到达，这个 session 之后只有 1 个 slot 在评分，没有用满 10 个。参考答案的 fallback 走 `StartGradingWorkers`，会启动 10 个 worker。
- rubric 没覆盖的缺陷 3：`Runtime.set(...)` 在构造后注入 Client（`src/app.ts:27`、`src/runtime.ts`），违反 skill "constructor-injected dependencies"（`core/application.md`）和 child-job pattern 中 "Client injected through the Flow constructor" 的写法。
- 次要问题：所有 `jsonCodec<T>()` 都没有给 `typeName` 和 `decode`，不符合 `typescript/typescript.md:106`。`ReportGrading` 调 RPC 时没传 Request ID。README 说 "server 限制每个 Channel 最多 1000 条 pending message"，评分时没有核实这个说法，方案为此把等待队列拆成两个 Channel。
- 优点：子 Flow 失败计入 `failed` 并释放 slot。controller 提供按 grading number 查询和重新评分的操作。ended session 的计数从 Client 读 Attribute。验收测试用真实 server 跑了容量和结束后拒绝两个场景，但没有测并发发送。
- 8/9
