# C17-survey-fieldwork / de694ebe 评分笔记

- 整体质量：较高。`FieldworkFlow` 是顶层 Flow，Flow ID 由 fieldwork number 派生；study 在 `startPanel.Execute` 里用稳定的 RequestID、`IDReuseDisallow` 和 `IgnoreError` 启动它，被拒的 admission 单独记录为 `Rejected`。结果通过 RPC 到 Channel，再由单写者 `collectOutcomes` 记入 Attribute，并配有 reconcile Timer。全程不用锁，WaitFor 里没有外部调用。quick study 的 stop 经过子 Flow 自己的 Step 调用 panel stop。编译和 visualize 都通过。
- 最严重的 Dex 规则问题（item 3）：30 天上限写成 `awaitFieldwork.WaitFor` 里的 Timer（fieldwork.go:164），`startOptions` 没有设 Flow `Timeout`（model.go:115）。结束 run 要靠 Worker 执行，不是 Dex 自己的 Flow timeout。
- 业务上最严重的问题（item 4）：claimed run 被团队 terminate，并在下一次 reconcile 之前被同号的新 run 替换时，`readTerminal` 每次都返回 nil（study.go:397-400）。这样 full study 永远不会关闭，quick 的 quorum 也会卡住，只在 item 4 扣一次。
- item 5：团队用 StopFlow 停掉的 run（仍是 latest run）被记为 `unavailable`（study.go:420），也不计入 `ended`（study.go:297）。quick study 因此达到半数也不关闭，剩下的 fieldwork 会继续付费。
- item 2 判通过：panel 失败时，Flow 以 `failed` outcome GracefulComplete，而不是 ForceFail。业务上满足"以 response count 或失败结束"。代价是 ID reuse 策略看到的是 completed。
- rubric 没覆盖的优点：stop 前 start 未确认时，先用同一 reference 补一次 start 再 stop，防止漏停（fieldwork.go:225-235）。`GetFieldwork` 前后两次 DescribeFlow 防止读到跨 run 的数据。
- rubric 没覆盖的缺点：fieldwork number 里含 study run ID，同一 study number 的重开会换一批 number。`unavailable` 在 full 报告里单列，不算 failed。
- 能避免失败的 skill 指引：
  - item 3：`references/core/flow.md` 的"Child jobs with their own identity"写明："When a child must end by a fixed limit known at start, each starter sets its Flow timeout"。伪代码也写了 `Flow timeout = the job's limit`。
  - item 4：同一节 reconcile 第 1 步写明："a latest run ID other than the claimed one goes to the business policy, for example record 'unavailable'"。不能一直返回空继续等。
  - item 5：同一节第 3 步写明："The claimed run is terminal: record its status"。quorum 是每种终态都要计数。
- 6/9
