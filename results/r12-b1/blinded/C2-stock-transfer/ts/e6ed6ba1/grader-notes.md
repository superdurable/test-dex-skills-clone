# e6ed6ba1 / C2-stock-transfer 评分说明

- 总体质量高：compile 与 `dexcli visualize` 均通过（0 error/0 warning）。检查库存、四个阶段、四个 undo、两个终止 Step 都是独立 Step，结构清晰，和参考答案的语义等价。
- 回滚设计比参考答案更细：每个阶段 `ExecuteFailure.proceedTo` 先撤销"失败阶段本身"（超时后可能已生效），再倒序撤销之前的阶段；撤销依赖 `reverse` 对未发生操作为 no-op 的约定（`src/warehouse.ts:21`）。
- 幂等 reference 为 `${flowId}:${operation}`，每个操作和撤销各不相同；Flow ID 由 transferId 派生，并配 `IdReusePolicy.DISALLOW`，保证 reference 不会因 ID 复用而冲突，这一点做得很周到。
- 状态：`transfer-status` Attribute 区分 in_progress/completed/refused/failed，启动时用 `InitialAttribute` 写入 in_progress，可随时读取；另加 progress/detail 两个 Attribute 供排查。
- 没有发现 Dex 规则违规：无时钟/随机决策，外部调用都在 Execute，所有 Attribute 都已声明。
- `heartbeatTimeoutMs` 与 `executeMethodTimeoutMs` 都设为 30s，符合 skill 中"heartbeat 超时不短于方法超时"的指引。
- rubric 未覆盖的点（加分项）：controller 用稳定 `requestId`（请求内容哈希）+ `ignoreAlreadyStarted`，重复请求附着到同一 run，同 ID 不同内容被拒绝；`RemoveSourceUnits` 处理了库存在检查后被别处取走的"insufficient"结果，只回滚已写的 dispatch note。
- rubric 未覆盖的点（可商榷）：拆成四个 undo Step 后，最坏情况下整个回滚可重试最长约 4 天，而不是业务说的"1 天"；按 rubric 的可接受替代方案不扣分。回滚失败时进入 `RollbackIncomplete` 并标记 failed，staff 可见，但没有人工介入入口（题目未要求）。
- 本解答没有失败项，因此无需指出对应的 skill 指引。

14/14
