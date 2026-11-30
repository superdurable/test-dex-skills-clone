# 65bebc29 / C1-expense-approval 评分笔记

- 总体质量高：单个 `claim` Attribute 加 `decisions` Channel，transactional 且加锁的 `SubmitDecision` RPC 原子地检查并记录决定；`awaitManager` 用 `AnyOf(ForOne, Timer(72h))`，并在加锁的 Execute 里先查队列里的决定再升级（`takeDecision`），处理了 Timer 与决定同时到达的竞态。compile 和 visualize 都通过。
- 付款在 `reimburseClaim.Execute`，reference 用 `ctx.FlowID()`，重试 7 天不限次数；Controller 的 `StartFlow` 用内容哈希 RequestID 加 `IgnoreError` 与 `IDReuseDisallow`，同号不同内容会被拒绝，设计正确。
- 最严重的 Dex 规则问题（不影响评分项）：`awaitManager` 的 `ExecuteRetry` 只有 `MaximumAttempts: 3, TotalDuration: 30s`（claim.go:113），一次短暂的 Attribute 读写失败就可能让 Flow 失败，卡在 awaiting_manager。
- 次要：visualize 报 `lock_requirement_not_declared`。`classifyClaim`、`applyDecision`、`reimburseClaim` 不加锁地对 `claim` 做 read-modify-write；因为 RPC 在这些状态下只拒绝、不写入，所以实际不会竞争，但没有用 `WritesRequireLock` 声明，也没有注释说明。
- 次要：`reimburseClaim` 设了 `HeartbeatTimeout: 30s`，但从不 heartbeat；它依赖调用 10s 超时和 Execute 30s 超时，目前不会出错。
- 次要：拒绝决定时返回 `accepted=false`（HTTP 200），不是 error。调用方能看到，所以第 5、12 项按「调用方被告知」判为通过。
- rubric 没覆盖的：director 的 ID 由提交者（员工）在提交时给出，员工可以自己指定审批人（README 承认没有鉴权）；`definitions.json` 和编译出的二进制 `expenseclaims` 留在 workspace（二进制已在 .gitignore 里）。
- 哪条 skill 指引能避免问题：设置 Execute retry 时，按 core/step.md 的 retry policy 和 failure route 内容考虑重试预算用完后怎么办，不给等待 Step 设 30 秒的短预算（sdk-go 默认 TotalDuration 是 Server 的 4 小时）；按 core/attribute.md 的「Lock the exact instance when ... read-modify-write」，在所有写入方统一声明锁要求，就能消掉 visualize 警告。
- 结果：16/16
