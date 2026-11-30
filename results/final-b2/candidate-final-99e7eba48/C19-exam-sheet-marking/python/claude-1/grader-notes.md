整体质量：好。单一 DispatchSheets 调度、top-level SheetGradingFlow、STATE 锁串行化 admission 和计数，结束用 force_complete_if_channels_empty(两个 Channel)，空 first batch 也走原子结束路径。
最严重的问题：第一批超过 2000 时控制器不在 start 前拒绝，Flow 内截断，溢出的 sheet 只记在 refused_at_start 里，站点不会得知（item 2）。
风险（未扣分）：
- StartSheetGradings 没有失败路由，重试耗尽后整个 session Flow 失败，等待中的 sheet 全部丢失。
- 没有 reconcile Timer（core/flow.md:91），grading 被 stop 后 slot 永久占用。
- Gateway 是构造后赋值的可变 holder，而 skill 要求 Client 通过 Flow 构造器注入（core/flow.md:87）；不在 rubric 内。
skills 与 rubric 冲突（记录）：core/patterns.md Short-lived parent 要求 RPC 不加锁、buffer limit 只是近似值，rubric item 4 要求加锁；本 run 加了锁。
失败归类：
- item 2：agent-slip。core/patterns.md Short-lived parent 写明 "Check the start batch against the limit at the start boundary."
8/9
