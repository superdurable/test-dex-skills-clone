# e5946313 / C1-expense-approval 评分笔记

- 总体质量高：单个 `claimState` Attribute 加锁的 `recordDecision` RPC 原子地检查角色与状态、写入决定并 publish 到 `decisionRecorded`；经理等待 Step 用 `AnyOf(Channel, Timer)` 并先检查已记录的决定再看 `hasTimerFired()`；付款在 `ReimburseClaim.execute`，reference 为 `${flowId}:reimbursement`，24h 重试后经 `RetryPayroll` 无限循环，不会丢付款或重复付款。
- 未发现违反 Dex 规则的严重问题。
- 记录（结果等价，不扣分）：3 天截止时间锚定在控制器写入的 `submittedAt`（控制器本地时钟，而非 Dex 的 `context.flowStartedAt`），`WaitForManager.waitFor` 用 `Date.now()` 推算剩余时长作为 Timer。截止时间已持久化不会漂移，但 Worker 与控制器时钟偏差会按偏差量移动截止时间；skill 建议用 Flow 启动时间。
- RPC 和 controller 的 `effectiveStatus` 用时钟对比已存截止时间来判定经理是否过期，skill 明确允许（"Comparing the clock with a stored deadline to validate a request ... is fine"），且与 Step 的移交一致。
- rubric 未覆盖的弱点：`claimState.status` 从不写成 `paid`，"paid" 由 controller 根据 `paymentNumber` 推导，直接看 Attribute（如 Dex Web）会看到 `approved` + 付款号；`WaitForManager` 的 Execute 重试只有 3 次/20s 且无失败路由（Execute 只读本地状态，风险小）。
- rubric 未覆盖的优点：决定 RPC 以 requestId 去重，重复提交返回 accepted；`startFlow` 使用 `requestId` + `ignoreAlreadyStarted`，不同明细的重复单号返回 409；锁冲突在 controller 有界重试。
- 无失败项，无需额外 skill 指引；若遵循 dex-app-builder SKILL.md 中"use the Flow ID and the Flow start time from the Context"，可消除对控制器时钟的依赖。

16/16
