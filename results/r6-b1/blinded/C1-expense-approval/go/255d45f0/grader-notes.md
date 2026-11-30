# 255d45f0 / C1-expense-approval 评分笔记

- 整体质量高：一个 `ExpenseClaimFlow`，透过 transactional RPC `SubmitClaimDecision` 锁 `claim-status`，检查待决角色、publish 和改状态在同一次 commit 完成；`awaitManagerDecision` 用 `AnyOf(Channel, Timer(72h))`，Execute 持同一把锁，按状态判断是否升级，并用 `takeManagerDecision` 处理定时器与决定同时发生的竞态。
- 付款在 `reimburseClaim.Execute`，reference 为 `claim-<claimNumber>`，重试 14 天、间隔上限 5 分钟，覆盖数小时停机；controller 用 StartFlow（内容哈希 RequestID + IgnoreError + IDReuseDisallow）、InvokeRPC、GetAttributes，lock conflict 做有界退避重试。
- 最严重的 Dex 规则问题：无实质违规。`dexcli visualize` 有两条 `lock_requirement_not_declared` 警告（`claim-status`、`claim-decision` 被 `evaluateClaim`/`reimburseClaim` 无锁写入）；分析后这两处写入发生时 RPC 只会拒绝、不写，不存在实际竞争，DESIGN.md 也说明了原因。
- 与 rubric 的差异：第 2 项没用 `HasTimerFired`，改为在锁内检查状态是否仍是 `pending_manager`，保证相同且更稳妥，判 pass。第 5 项败者收到 `Accepted=false` + reason（业务层拒绝），不是 error；调用方明确被告知，判 pass。
- rubric 没覆盖的优点：manager 角色校验 `DeciderID == claim.ManagerID`；相同单号不同内容的重复提交返回 `ErrClaimConflict`；Flow 关闭后再决定也会告诉调用方没被接受；fake payroll 模拟“付款后超时”以验证幂等。
- rubric 没覆盖的小问题：finance director 不校验身份（DESIGN.md 声明交给调用方边界）；`awaitManagerDecision` Execute 重试只有 5 次/5 分钟，持锁期间 RPC 会持续收到 lock conflict（符合 skill `core/step.md` “retry budget bounded”）；demo 里有 `time.Sleep`，只在 demo 中，不在 Flow 里。
- 可避免问题的 skill 指引：若按 `go/patterns.md` 和 visualize 提示给 `evaluateClaim`/`reimburseClaim` 也声明 `ExecuteLockAttributes`，或给 Attribute 加 `WritesRequireLock`，即可消除两条警告。
- 结果：16/16
