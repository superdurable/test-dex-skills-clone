# f94dbd33 / C2-stock-transfer 评分说明

- 整体质量高：CheckStock 只读检查后进入四个独立 Step，各自 1h `totalDuration` 重试并经 `onExecuteFailureProceedTo` 路由到对应的 Rollback Step；回滚按 4→3→2→1 倒序，1 天重试，最后 `forceFail` 并写 `FAILED`。
- 引用 `flowId + 操作名` 与 `+ "-reversal"`，跨重试和 Worker 重启稳定、每个操作不同，满足"永不重复应用"。
- 状态用 `transfer-status` Attribute 区分四种值；controller 用 `startFlow` + `getAttributes` 读同一 Flow ID，并用确定性 `requestId` + `ignoreAlreadyStarted` 去重重试的启动。
- 最严重的 Dex 规则问题：无。
- 小问题（rubric 不评）：`maximumAttempts(100000)` 是魔法数，实际由 `totalDuration` 约束；`getTransferState` RPC 未被 controller 使用；`dexcli visualize` 有 2 个 `start_input_unresolved` warning（`TransferRequest` 定义在另一个文件，不影响正确性）；未传 transferId 时 controller 生成 UUID，调用方重试会开第二个 transfer。
- rubric 未覆盖的优点：回滚把"失败的那一阶段"也一并撤销（超时后可能已生效），配合 no-op 的 `reverse` 正确处理了"已应用后超时"；回滚耗尽 1 天后有 `ReversalIncomplete` Step 标记 FAILED 并提示人工介入，而不是让 run 直接失败留下不明状态。
- rubric 未覆盖的点：CheckStock 本身读失败 1h 后会走 RollbackAfterCheck 标记 FAILED（而非 REFUSED），语义合理。
- 无失败项，无需引用 skill 补救建议。

14/14
