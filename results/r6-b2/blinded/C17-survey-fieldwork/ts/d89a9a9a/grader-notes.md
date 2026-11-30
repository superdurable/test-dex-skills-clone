# C17-survey-fieldwork / d89a9a9a 评分笔记

- 整体质量：较高。采用 skill 的 "Top-level child Flows" 设计：`FieldworkFlow` 以 fieldwork number 作 Flow ID，由 `StartStudyFieldwork` 通过注入的 Client 用稳定 Flow ID 和 Request ID 启动；子 Flow 通过 `recordFieldworkOutcome` RPC 写入 `fieldworkReports` Channel 回报，父 Flow 再用 6 小时 reconcile Timer 读 DescribeFlow 兜底。full 等全部，quick 到 ceil(n/2) 后由 `CloseQuickStudy` 逐个 StopFlow 并记录 stopped 编号。compile 和 visualize 都通过（只有 `start_input_unresolved` 警告）。
- 最严重的 Dex 规则问题：30 天上限没有用 Flow timeout，而是在子 Flow 里用 `goToMany` 并行一个 `FieldworkTimeLimit` Timer Step（`src/fieldwork-flow.ts:68-77`）。skill 明确要求 "A deadline for the whole process: The Flow timeout ..., not a competing Step"，并要求 "Give every child its own Flow timeout"。Timer Step 无法结束一个没有 Worker 接的 Flow，也不是服务端强制的绝对截止。
- 次要问题：`ReportFieldworkOutcome` 调父 RPC 时丢掉了 requestId（`src/controller.ts:75` 的 `void requestId`），skill 要求回报带 `report:<child Flow ID>`；父端按 fieldwork number 去重，所以没有错误效果。reconcile 时把 typed `FlowNotFoundError` 当可重试错误（`controller.ts:51`），skill 要求交给业务策略。直接启动和 study 启动共用 `start:<number>` 的 Request ID，但请求内容不同（有无 studyNumber）。
- `CollectResponses` 把 execute 和 heartbeat timeout 设成 30 天、retry 总时长 90 天，对“问一次 count”的简单版本偏大，但无害。
- rubric 没覆盖的优点：`RecordFieldworkOutcome` 用 Attribute lock + `deadEnd` 防止 Timer 和结果竞争导致双重 outcome；`AbortStudy` 处理启动失败并停止已启动的 fieldwork；StopFlow 后按 skill 的 reconcile 读 outcome，把刚结束的列为 ended。
- rubric 没覆盖的风险：quick 和 full 共用一个 Channel range(1,100) 循环，外部被 terminate 的 fieldwork 最多延迟 6 小时才被计入，"as soon as" 有延迟；这是 skill 认可的 reconcile 方式，不扣分。
- 若遵循 skill 可避免的失败：item 3 —— `dex-app-builder/SKILL.md` 中 "A deadline for the whole process" 一行和 `references/core/flow.md`「Child jobs with their own identity」里 "Flow timeout = the job's limit" 及 "Give every child its own Flow timeout"。
- 结果：8/9
