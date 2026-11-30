# C19 / 9550f04b 评分说明

- 整体质量较高：编译和 `dexcli visualize` 均通过。设计采用 skill 中“有自己业务身份的顶层子 Flow”模式：`StartGrading` 用稳定 Flow ID（grading number）、稳定 requestId、`DISALLOW` + `ignoreAlreadyStarted` 启动 `SheetGradingFlow`；`AwaitGrading` 用 `gradingReports.forOne()` 加 reconcile Timer 持久地等待结果；10 个 `HandleSheet` worker 用 `forOne` 实现并发上限。
- 最严重的 Dex 规则问题（第 5 项失败）：结束判断没有用 `ForceCompleteIfChannelsEmpty`，而是在锁住的 `outstanding` 计数为 0 时直接 `forceComplete`（`MarkingSessionFlow.java:264-270`）。`submitSheet` 只拒绝 `ENDED`，不拒绝“尚未 OPEN”（`:78`），而 `OpenSession` 用 `outstanding.set(sheets.size())` 覆盖计数（`:118`）。因此首个 Step 执行前到达的 sheet 会让计数少算，session 会在还有 sheet 等待或正在 grading 时被强制结束；被已消费但 Execute 未提交的 Step 持有的消息会随 Flow 关闭一起丢失。
- 避免方法：skill `patterns.md#short-lived-parent` 写明“The intake opens only when the first Step has queued the start batch. An RPC before that is rejected”，以及“Use the atomic complete-if-Channels-empty decision”；`step.md` 说明 Channel 在消费它的 Step 完成 Execute 前对 `ForceCompleteIfChannelsEmpty` 仍算非空。照做任一条都能堵住这个漏洞。
- 次要问题：同一原因也让 2,000 等待上限在开场窗口内可被少量突破（早到的 sheet + 2,000 首批），且 waiting 计数会偏低；`ReportGrading` 调用父 RPC 时没有设置 `requestId`（skill 建议 `"report:" + childFlowId`），重试会在 ChannelMap 留下重复的 pending 报告（无害但不干净）。
- 第 4、7 项用锁住的计数（`outstanding - grading`）代替 Channel size，属于等价机制，判为通过；第 1 项顶层 Flow 方案属 rubric 允许的替代方案。
- rubric 未覆盖的优点：重发 sheet 用 `acceptedSheets` 去重并返回 `ALREADY_ACCEPTED`；grading 失败经 `onExecuteFailureProceedTo` 计入 `failed` 并释放 slot；`getGrading` 支持按 grading number 查询。
- rubric 未覆盖的缺点：第 5 项的“首个 Step 之前的 RPC”窗口只在第 2 项的空批次场景中提到，没有覆盖“非空批次 + 计数覆盖”这种情况。

结果：8/9
