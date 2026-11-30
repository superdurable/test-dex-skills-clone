# 3fe0ba1c / C4-budget-revision 评分笔记

- 总体质量高：`OpenRound` 用 `Join.fork` + `goToMany` 并行审批；单个 `spreadsheetToken` 在 fork 前发布一次，`TakeSpreadsheetTurn` 用 `forOne` 取 token，open/compute/save 三个独立 Step 各自 `maximumAttempts: 2`。
- 每个区段内 Step（含 handoff）都用 `ExecuteFailure.proceedTo(ReleaseFailedTurn)` 归还 token 并记 failed；obsolete 在 `ComputeRevision` 同一 Execute 内归还 token 并 `endBranch(withdrawn)`。
- 汇总用 `Join.forAllBranches` 代替参考答案的 Channel `ForN`，保证相同（每个分支恰好一条结果），按 rubric 第 2 条规则判为等价通过。
- 报告同时写入 `report` Attribute 和 completion output；controller 用 `startFlow`（每季度一个 Flow ID）+ `waitForFlow` + `getAttributes` 读取。
- 额外加分点：审批耗尽走 `RecordApprovalFailure`，不占 token 也计入报告；balance 用 Attribute 保存，与 token 归还在同一 Execute 中原子提交。
- 最严重的 Dex 规则问题：无。长时 Execute（审批 6h、compute 20min）把 heartbeat 超时设为与方法超时相同而不发 heartbeat，这符合 skill "silent calls need a higher heartbeat timeout" 的允许做法。
- 小问题（rubric 未覆盖）：handoff Step 失败时记录的 `startedAt`/`finishedAt` 为 null；balance 以 `doubleCodec` 存整数分，可用但不够精确；controller 只在 `run` 期间托管 Worker，等待 2 分钟后需重跑续等。
- rubric 未覆盖的好处：输入校验（季度格式、部门唯一）、`requestId` 去重与 `IdReusePolicy.DISALLOW` 防重复启动。
- 无失败项，无需额外 skill 指导。

14/14
