# 52779355 / C4-budget-revision 评分笔记

- 整体质量高：`startRound` 用 `GoToMany` 并行发起检查，单个 `apply-turn` token Channel 覆盖 open/compute/save 整段，三个 stage 各自是独立 Step、各 2 次重试，耗尽后经 `applyFailed` 到 `recordOutcome` 归还 token；`compileReport` 用 `Finished.ForN(count)` 汇合后以完成输出返回报告。编译和 `dexcli visualize` 都通过。
- 未发现严重的 Dex 规则违规。WaitFor 只等 Channel，外部调用都在 Execute 里，token 只在 `recordOutcome` 一处释放，并且和 outcome 记录在同一次提交里。
- 与 reference 不同的地方：withdrawn 不是在 compute 的同一个 Execute 里发布 token，而是多走一个内部 Step `recordOutcome` 再发布（flow.go:337-339）。这个 Step 不做外部调用，持久性保证相同，因此判 pass。开始时间在拿到 token 的 handoff Execute 里记录，等价于进入临界区的时刻。
- 时间预算正确：check Step 的 method/heartbeat timeout 都是 5h，compute Step 都是 10m，`dex.Context` 通过 `http.NewRequestWithContext` 传给 HTTP 调用，Go 可以感知取消。HTTP client 没有设置超时，但已经由 ctx 约束，所以没问题。
- rubric 没覆盖到的风险：controller 只通过只读 RPC `GetRoundStatus` 读报告，没有用 `WaitForFlow` 或完成输出。根据 InvokeRPC 文档，终态 Flow 只有在执行仍被保留时才能响应这个查询，保留期过后财务人员就读不到报告了；改用完成输出读取会更稳。
- rubric 没覆盖到的问题：`Departments` AttributeMap 以部门名作为 key，部门重名会互相覆盖；controller 会拒绝重名（main.go:135），但 Flow 本身没有防护。
- rubric 没覆盖到的优点：`sheet_version` 兼容数字和字符串；approval 结果不是 `passed` 时记为 failed 并写明原因；有实时进度 RPC。
- 服务日志里 open/save 对同一部门出现多次 applied，与多轮测试运行的次数一致，没有看到同一轮内重复保存的证据。
- 没有失败项，因此不需要指出用哪条 skill 指导能避免失败。

15/15
