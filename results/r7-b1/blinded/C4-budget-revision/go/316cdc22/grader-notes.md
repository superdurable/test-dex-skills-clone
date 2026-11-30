# 316cdc22 C4-budget-revision 评分说明

- 整体质量高：设计与参考答案几乎一致。一个 token Channel 在 fork Step `BeginRound` 中只发布一次，`EnterRevision` 用 `ForOne` 交接，open/compute/save 三个 Step 各自 `MaximumAttempts: 2` 重试，所有出口（saved、withdrawn、retry 耗尽）都经 `leave()` 归还 token；`FinishRound` 用 `ForN(count)` join，报告既写 Attribute 又作为 completion output。
- 编译和 `dexcli visualize` 均通过，0 warning。
- 没有发现严重的 Dex 规则违规：WaitFor 不碰外部系统，没有 cancel 掉 section 内的 Step，Channel 和 Attribute 都声明在 persistence schema 里。
- rubric 没覆盖的不足：`CheckApproval.Execute`（flow.go:90-92）没有调用任何 fake approval 函数，审批检查是空操作。prompt 要求用返回固定结果的函数替代外部服务，所以这里少了一个审批 fake；`ApprovalFailed` 路径实际不可达。README 写明了「Approval always passes」这个假设。
- 小问题：`HeartbeatTimeout` 设成和 Execute timeout 相等但从不发 heartbeat，属于多余配置；`GetDexSummary`/`GetDexDisplay` RPC 返回空 map，没有实际作用。
- rubric 没覆盖的优点：controller 用输入哈希作为 `RequestID`，加上 `AlreadyStarted IgnoreError`，可以幂等地重新 attach；校验了部门名唯一以及内部字段不能由调用方传入；README 指出真实服务需要幂等，以及 save 结果不确定时要先对账。
- 没有失败项，所以不涉及「按哪条 skill 指引就能避免」的分析。如果要补审批 fake，可以按 skills 里外部调用放在 Execute、用 fake 函数返回固定结果的指引来做。

rubric_passed/rubric_total: 14/14
