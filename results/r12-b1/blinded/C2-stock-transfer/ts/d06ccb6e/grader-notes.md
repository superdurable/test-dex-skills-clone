# d06ccb6e / C2-stock-transfer 评分说明

- 总体质量高：检查、四个阶段、反转各自独立成 Step；每个阶段 `executeRetry.totalDurationMs` 为 1 小时，并通过 `ExecuteFailure.proceedTo(BeginReversal)` 进入反转；`ReverseWarehouseWrites` 的重试预算为 1 天，耗尽后还有 `RecordReversalFailure` 记录「restoration unconfirmed」，比 reference 更完整。
- 引用：正向操作用 `${flowId}:${stage}`，反转用 `${reference}:reverse`，跨重试和 Worker 重启都稳定，并且每个操作各不相同。
- 状态：`warehouse-transfer-state` Attribute（jsonCodec）区分 in_progress/completed/refused/failed，启动时通过 `InitialAttribute` 设为 in_progress；refused 以 `gracefulComplete` 结束（可接受的替代写法）。
- 反转只覆盖已完成阶段加上「可能已应用」的失败阶段，按逆序执行；依赖 `Warehouse.reverse` 的约定：未应用的引用不做操作，并封住迟到的正向调用。设计正确。
- 没有发现 Dex 规则违规：Step 代码不读时钟、不用随机数；外部调用只在 execute 里；Attribute 已在 persistence schema 中声明。
- 额外做法：检查库存失败（1 小时内仓库不可用）会路由到 `RecordStockCheckFailure` 并标记 failed，rubric 没有覆盖这一点，属于加分。controller 用 `requestId` 加 `ignoreAlreadyStarted` 让重复提交拿到同一个 run，也不在评分范围内。
- 次要问题：`BeginReversal` 只是改状态的 Step，增加了图的节点，但不影响正确性；`failedWrite` 在状态缺失时抛错，会让 Step 一直重试，不过正常路径下不会出现。
- rubric 没有覆盖：stub 没有库存状态，代码里的 `reverse` 约定只写在注释里，没有可运行的 fake 来演示「未应用就不做操作」。
- 没有失败项，所以不需要对应的 skill 指引。
- 14/14
