# 3ff2acce / C7-adoption-withdrawal 评分笔记

- 总体质量高：采用 rubric 允许的替代设计，Step 内用 Client 以稳定 Flow ID（`visit-<appNo>`）和固定 requestId 启动顶层 `HomeVisitFlow`，访视结果由访视 Flow 经 `reportVisitResult` RPC 发布到 `visitResults` Channel；编译与 `dexcli visualize` 均通过（仅 4 条 `start_input_unresolved` 警告）。
- 撤回竞态处理正确：`withdrawals` Channel 声明在最前，两个 Execute 都先检查撤回；对账 Timer 在 canonical order 中先于 Channel，但 Execute 通过 `addExecuteLoadChannel(withdrawals)` 先看 `withdrawals.size`，Timer 不会压过已就绪的撤回。
- `CloseWithdrawn` 在 Execute 里 `stopFlow` 访视，把 not-found/not-active/closing 视为已结束，再 `forceComplete(WITHDRAWN)`；只有真正停下时才写 `stoppedVisitNumber`。21 天超时由 `HomeVisitFlow.startOptions()` 统一提供，申请、合作方启动和重试三处都用它。
- 最严重的 Dex 规则问题：无。Client 通过构造函数的 `Supplier<Client>` 延迟取得，与参考答案同一模式，不算事后注入。
- rubric 未覆盖的次要问题：访视团队手动停止访视时，申请的每日对账会把“非 RUNNING 且无结果”判为 FAILED 并直接拒绝申请；`retryVisit` 传入的 `applicationFlowId` 为 null，重试后的访视不会回报申请（只能靠对账读 Attribute）；`ReportVisitResult` 调用 RPC 时没有 requestId，Execute 重试可能重复发布（`forOne` 只消费一条，影响小）。
- rubric 未覆盖的优点：`RequestHomeVisit` 处理访视编号被合作方占用（`FlowAlreadyStartedException`）的情况；启动前已到达的撤回直接关闭、不派访视；RPC 端校验状态，决定后撤回返回 NO_CHANGE。
- 没有失败项，因此不需要指出遗漏了哪条 skill 指引；若要降低对账复杂度，可按 skills 的 SubFlow Condition 方式等待访视 Flow 结果，省去 Timer 对账与回报 RPC。

14/14
