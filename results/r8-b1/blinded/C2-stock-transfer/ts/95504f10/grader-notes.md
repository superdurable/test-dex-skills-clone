# 95504f10 / C2-stock-transfer 评分笔记

- 整体质量高：编译与 `dexcli visualize` 均通过；四个阶段各占一个 Step，每个阶段 `totalDurationMs: HOUR_MS`，`ExecuteFailure.proceedTo` 把重试耗尽路由到本阶段的 undo Step，再按逆序串到前面的 undo，最后 `MarkFailed` `forceFail`。
- 补偿设计合理：反向从失败阶段本身开始（超时后可能已生效），`undo(undoRef, opRef)` 对未发生的操作是 no-op，避免凭空加回库存；正向与反向都用 `${flowId}:<stage>` / `${flowId}:undo:<stage>`，跨重试与 Worker 重启稳定。
- 状态：`transfer-status` Attribute 覆盖 in-progress（`InitialAttribute`）/completed/refused/failed；Controller 用 `client.getAttributes` 读同一 Flow ID，关闭后仍可读。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：反向重试耗尽后有 `ReversalIncomplete` 终态并标记需人工处理；`WarehouseRejectedError` 作为永久业务拒绝直接 `goTo` undo Step，而非在 Execute 内联补偿；start 用确定性 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 去重。
- rubric 未覆盖的小问题：依赖假设的 `undo(reference, originalReference)` 接口（README 已说明）；CheckStock 自身不可用 1 小时后标记 failed 而非 refused（README 已说明，合理）；`transfer-stage` 在 effect 之前设置，仅为展示用途，无害。
- 无失败项，无需额外 skill 指引。

14/14
