# 1c6e015b / C4-budget-revision 评分说明

- 总体质量高：critical-section 模式完整落地。`startRound` 发布唯一 token 并用 `GoToMany` 为每个调整开分支，加上 `buildReport` join；`enterApplySection` 用 `ApplyToken.ForOne()` 做纯 handoff，open/compute/save 三个独立 Step 各自 `MaximumAttempts: 2`，并都用 `ExecuteFailure` 转到对应的 release Step 记录 failed 并归还 token。
- obsolete 在 `computeRevision` 同一个 Execute 内记录 withdrawn、归还 token 后 `DeadEnd`；`Revised` 放在 Step 输入里，save 重试不会重新 compute。编译和 `dexcli visualize` 都通过，没有诊断。
- 没有发现严重的 Dex 规则违规。较小的问题：controller（`cmd/controller/main.go:108-123`）每 500ms 轮询 read-only RPC `GetRoundState`，直到报告出现，之后才调 `WaitForFlow`，而且没有 decode typed output。skill（dex-app-builder SKILL.md "Wait with Attribute match, not polling"）建议用 `WaitForFlow` 加 `DecodeSingleOutput`，或者用 Attribute match 等待，不要轮询。
- `enterApplySection` 没有设 `ExecuteRetry`，它的 `ExecuteFailure` 路由在默认重试下可能永远到不了；但它的 Execute 只写 Attribute，没有实际风险。
- 额外设计：审批不通过记为 `rejected`（prompt 没有规定这种情况），审批检查耗尽重试记为 failed，都发布到 `Done`，所以 ForN 计数仍然正确。开始时间取在拿到 token 之后（参考答案取在 open Step），两者等价。
- rubric 漏掉的地方：没有检查 approval check 失败或被拒的路径会不会让 join 少一条记录（本解处理正确）；也没有检查 controller 是否用轮询代替等待（本解有这个问题，但 rubric 没有为此扣分）。
- 外部调用都传了基于 FlowID/index/stage 的 idempotency key，长时间检查也配了匹配的 heartbeat timeout，做法很好。

rubric_passed/rubric_total: 14/14
