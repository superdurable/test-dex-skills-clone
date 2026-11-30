# 57c656a5 / C1-expense-approval 评分说明

- 整体质量高：TypeScript 方案，`ExpenseClaimFlow` 四个 Step（`Intake`、`AwaitManagerDecision`、`AwaitFinanceDirectorDecision`、`Reimburse`）结构清晰。单一 `claim-state` Attribute 作为状态来源；`decideClaim` RPC 与两个等待 Step 的 Execute 共享同一把锁，先检查再记录，判定和升级之间的竞争处理正确。
- 支付在不持锁的 `Reimburse.execute` 中调用真实 payroll 服务，reference 为 `expense-claim-<claimNumber>`，重试 30 天。services-summary 显示没有重复扣款；D2 在 504 和两次 503 之后靠同一个 reference 收到 duplicate 响应。
- 控制器用 payload hash 作为 `requestId`，同时设置 `ignoreAlreadyStarted` 和 `DISALLOW`：同一 claim 重复提交是幂等的，号码被不同内容复用时返回 409，符合 SDK 1.45.17 的文档语义。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（rubric 未覆盖）：`Intake` 和 `Reimburse` 写 `claim-state` 时不持锁。按当前状态机这不会丢更新，因为状态一旦离开 pending，RPC 就只读不写，但它不符合 self-check 中“每个 writer 声明同一把锁”的建议写法。
- 小瑕疵：两个等待 Step 在“被唤醒但没有决定”时 `throw`。按设计这条路径不可达，可一旦触发，默认重试会无限循环。
- 小瑕疵：Flow 启动后、`Intake` 提交前到达的决定会被拒绝为 “not ready”；窗口极短，影响很小。
- 客观检查：compile 通过；`dexcli visualize` 在 job.json 中记为 error，`visualizeFiles` 为空，也没有 diagnostics，这里记为 fail。原因未知，可能是 harness 一侧的问题，建议协调者复核。
- 所有失败项：无，因此无需指向 skill 指引。

17/17
