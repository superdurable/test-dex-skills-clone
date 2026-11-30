# afb4065f / C4-budget-revision 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过；设计和参考答案一致，是 critical-section 模式：`StartRound` 只发布一个 `Turn` token，用 `Done.Fork` 开出并行的 `CheckApproval` 分支，`AwaitTurn` 是纯 handoff（只用 `ForOne` 拿 token），open、compute、save 是三个独立 Step，各自 `MaximumAttempts: 2`。
- 互斥区内每个 Step（包括 handoff）都有 `ExecuteFailure` proceed-to 释放 Step，它在同一个 Execute 里记录 failed 并归还 token；compute 返回 obsolete 时同样在一个 Execute 里记 withdrawn、归还 token，再 `EndBranch`（DeadEnd）。
- 汇合用了 Join `ForAllBranches`，没用参考答案的 Channel `ForN`，是 rubric 允许的等价做法；结果放在 AttributeMap `outcomes` 里，汇合 Step 声明了 `ExecuteLoadAttributeMaps`，汇合逻辑正确。
- 报告同时是 completion output 和 `report-text` Attribute；controller 用 `StartFlow`（按季度生成 Flow ID、RequestID 由请求内容 hash 得到）+ `WaitForFlow` + `DecodeSingleOutput`，另外用只读 RPC `GetRoundStatus` 显示进度。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的优点：外部调用都带 `FlowID/StepExecutionID` 幂等键，重试时不变；`StartedAt` 在拿到 token 时记录一次并随 input 传下去，open 重试时不会被改写；department 重名时按 input 位置区分；check 失败的路径不持有 token，也不会归还 token。
- rubric 没覆盖的小问题：审批“拒绝”只能用 error 表示，所以拒绝也会被重试一次再记为 failed，没有区分“拒绝”和“服务故障”（prompt 没要求，不扣分）；`AwaitTurn` 没有显式 `ExecuteRetry`，failure route 只是保险（它的 Execute 实际上不会失败）。
- 没有失败项，所以不需要指出哪条 skill 指引能避免失败；这次的实现符合 skill 里 critical-section 的规则（一个 token、每个出口都归还、handoff 不做受保护的工作）。

14/14
