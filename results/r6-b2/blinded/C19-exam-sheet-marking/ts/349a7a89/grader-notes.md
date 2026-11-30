# C19 349a7a89 评分笔记

- 总体：TypeScript 实现紧凑，能编译。session 是一个 Flow（`MarkingSession`），用一个加锁的 `sessionState` Attribute 保存等待队列、最多 10 个进行中的条目和已评分计数。只有一个 `DispatchSheets` 循环负责分配，最后用 `forceCompleteIfChannelsEmpty` 加 wake Channel 原子结束。评分任务是 top-level `GradingJob` Flow，ID 稳定，完成后通过 RPC 回报（direct-record 变体）。并发上限、2000 上限加锁、原子结束、结束后拒收和 controller 都正确。
- 最严重的 Dex 规则问题：子 Flow 失败后不会回报。`ScoreSheet` 设置了 `maximumAttempts: 3`（flows.ts:73），`LaunchGrading` 和 `ReportGrading` 用默认的 4 小时重试预算，但没有失败路由，没有 Flow timeout，也没有 reconcile Timer。一旦评分任务失败，它在 `active` 里的名额永远不会释放，session 永远不会自己结束。skill flow.md 的 "Child jobs with their own identity" 明确要求处理这种情况（失败路由到回报 Step，或保留 reconcile Timer），因此第 1 项不通过。
- 第 9 项：等待队列放在 Attribute 列表里，RPC 每次都重写整个列表，另外配一个 wake Channel。这违背 rpc.md 的 "Enqueue work: publish to a Channel, let a Step consume it" 和 patterns.md 的 "check the Channel size; do not keep a separate waiting counter"。`session-state`、`session-wake` 这类名字也是通用名，不是领域名。
- 其他风险（rubric 没覆盖）：`deps.client`/`deps.session` 在构造后才赋值（main.ts:7,12），违背 application.md 的构造函数注入规则。`submitSheet` 只在 waiting/active 里查重；已经评过的 grading number 再提交时，`ignoreAlreadyStarted` 加 DISALLOW 不会启动新任务，也不会回报，session 会卡住（README 把这归为调用方的唯一性假设）。regrade 不占 session 名额，可能超出 license 的 10 并发。
- `dexcli visualize` 失败：两个 Flow 写在同一个 flows.ts 里（`multiple_flows`）。这是 objective 检查，不影响 rubric。
- 做得好、rubric 没记分的地方：首批 sheet 用 InitialAttribute 随 start 原子提交；controller 区分了 ended 和 not-found；lock conflict 时返回 503，让调用方用同一个 requestId 重试。
- 怎样避免这些失败：按 flow.md "Child jobs with their own identity" 给子 Flow 加 Flow timeout、失败回报或 reconcile Timer，可以避免第 1 项失败。按 patterns.md "Short-lived parent" 的骨架（等待 sheet 进 Channel，worker Step 用 `ForOne` 消费，RPC 只看 Channel size 并 publish）可以避免第 9 项失败。

rubric_passed/rubric_total = 7/9
