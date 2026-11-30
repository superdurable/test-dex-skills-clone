# 40281bad (Python) grader notes

- 整体质量高：异步 SDK 用法正确（`allow_async_handlers=True`、`AsyncWorker`），每个阶段独立 Step、1 小时重试、失败路由进入从失败阶段开始的逆序补偿链，每个补偿 1 天重试，最后 `force_fail`。
- 引用 `<transfer_id>:<stage>` 与 `<ref>:reversal` 稳定；补偿按原引用撤销并是 no-op，覆盖"超时但已生效"。
- 状态 Attribute 在 start 时设为 in_progress，后续 refused/completed/failed 由 Step 写入；还有 stage/detail 便于运营查看。
- `RemoveUnitsFromSource` 对 `InsufficientStockError` 用 `go_to(ReverseDispatchNote)` 而不是在 Execute 内补偿，正确。
- 有真实 server 集成测试，验证超时后重试不重复生效；没有缩短 1 小时/1 天的重试时长。
- 没有发现 Dex 规则违规。无失败项，无需归因。

14/14
