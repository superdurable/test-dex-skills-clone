# f2e0b612 评分笔记

- 整体质量：高。决定 RPC 锁 `claim-status`，用 `claim-decision` Attribute 是否存在作为“已有决定”的原子判据；经理 Step 共享同一锁，先读已接受的决定再看 `HasTimerFired`，正确处理 Timer 与决定的竞争。付款重试 24h 后等待人工 `RequestPayrollRetry`；集成测试覆盖升级（SkipTimer）、迟到经理决定、超时后已付款和单次付款。
- 失分（10）：决定 RPC 只写 `claim-decision` 并发布，`claim-status` 仍是 `PENDING_MANAGER`、`claim-pending-decider` 仍是经理，要等等待 Step 的 Execute 运行 `recordOutcome` 后才变为 APPROVED 或 REJECTED。决定刚被接受时，“谁需要决定”的读数是错的，败者被告知“已有决定”，但状态仍显示待定。
- 最严重的 Dex 规则问题：同上，read-after-write 一致性。skill client.md 规定 RPC 写之后的 Client Attribute 读是强一致的，状态应在 RPC 内写入。
- rubric 未覆盖：`SubmitClaim` 用 `WaitForStepCompletion` 等首个 Step 完成，读后写处理得好；director 身份通过 Flow 构造注入；`GetDexSummary` 为空。
- 可避免失败的 skill 指引：client.md read-after-write 矩阵；审批模式中由 RPC 在锁内写入 decided 状态再发布。

15/16
