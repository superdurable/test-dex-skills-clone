# a71be0de 评分笔记（C7-adoption-withdrawal, Java）

- 总体：编译和 `dexcli visualize` 都通过。采用"Client 启动顶层 `HomeVisitFlow` + RPC 回报 + 5 分钟 reconcile Timer"的替代设计，访问 Flow 有 21 天 Flow timeout、合作方启动路径一致，withdraw 走 RPC，`StopVisit` 在 Execute 中 `stopFlow` 并记录 `stoppedVisitNumber`。整体能工作，但设计偏重（7 个 Step、单一 wake Channel `UPDATES` + Attribute 状态机），可读性和 FDG 可视化都不如两个 `AnyOf` 直观。
- 最严重的 Dex 规则问题：`FinalizeDecision`（AdoptionApplicationFlow.java:266-272）在 decision 已被 `CounselorReview` 消费后再等 1 秒 Timer "withdrawal-priority-window"，期间到达的 withdrawal 会推翻已提交的 counselor 决定。这违反业务要求"决定后的撤回不改变任何结果"，也违反 skill 规则："never wait for new events with a clock or Timer grace window"（dex-app-builder/SKILL.md "Ranked events keep their business priority rule"）以及 Cancel with child Flows 中"A cancel that arrives after the last decision was consumed ... cannot change the outcome"。第 6 项因此失败。
- 次要问题：`cancelClaimedVisit` 只捕获 `FlowNotActiveOrNotFoundException`，没有把 `FlowClosingException` 当作已停止（skill 明确要求），靠 Execute 重试后读到非 RUNNING 状态才恢复；第 4 项按等效结果给过。
- 次要问题：应用 Flow 用 5 分钟 Timer 循环 reconcile 访问状态，最长 21 天约 6000 轮 AwaitVisit/ResolveVisit，history 增长明显；skill 允许"parent polls its terminal state"，rubric 未覆盖此成本。
- rubric 未覆盖（正面）：start 用稳定 requestId + `ignoreAlreadyStarted` + 运行 ID claim 校验；保留 `adoption-` 前缀防止合作方占用访问号；visit team 的 retry RPC；RPC 锁冲突重试。
- rubric 未覆盖（负面）：withdraw 和 decision 共用一个 wake Channel，事件含义靠 Attribute 携带，偏离 skill 推荐的"每类事件一个 Channel、cancel 先声明"的简单形状；visualize 有 `start_input_unresolved` 和 `unused_resource` 警告。
- 若遵循 skill 的 Cancel with child Flows 模式（withdrawal Channel 先声明于每个 wait、决定消费即终结、不加 grace window），第 6 项即可通过且代码量大幅减少。
- rubric_passed/rubric_total: 13/14
