# 3f53a75e / C4-budget-revision 评分笔记

- 总体质量高：Go 编译和 `dexcli visualize` 都通过，调用的是提供的 approvals 和 spreadsheet 服务（没有 fake），services-summary 里没有重复 apply 或多个 reference。
- 设计和参考答案不同：没有用 token Channel，而是 `approved` 队列 Channel 加一条单消费者 Step 链（`TakeApprovedAdjustment` -> `OpenDraft` -> `ComputeFigures` -> `SaveSheet` -> 回到 Take）。只启动一个消费者（`revision_flow.go:88`），每条出口都回到 Take，互斥覆盖 open 到 save 的整段，和单 token 的保证相同，所以第 2、4、5、9、13 项按“等价机制”判通过。
- 时间预算正确：check Step 的 method/heartbeat timeout 都是 4h1m，compute 是 5m15s，`MaximumAttempts: 2` 加有界的 `TotalDuration`，`ctx` 一路传进 `http.NewRequestWithContext`，还有逐次调用的 client timeout。
- 最严重的 Dex 规则问题：没有违反规则的硬伤。小风险：handoff Step `TakeApprovedAdjustment` 没有 `ExecuteFailure` 路由，用的是默认重试（4 小时），Execute 里还有显式的 `len(items) != 1` 报错。如果它在取出队列项之后重试耗尽，这个唯一的消费者会消失，后面所有调整都会被卡住（参考答案给 handoff 也配了失败路由）。它不调用外部服务，所以本轮判通过。
- 第 14 项的边界：`PublishReport` 用 `ForceComplete` 结束 Flow，会取消还在 WaitFor 里等待的 Take Step。这一步不做受保护的工作，取消无害；用 `GracefulComplete` 也可以，但单消费者的设计正需要强制结束。
- rubric 没覆盖到的：好的方面，`DepartmentProgress` AttributeMap 可以实时看进度，控制器有幂等的 RequestID 和 `IDReuseDisallow`，输入校验也完整。不足：报告只放在 Attribute 里，没有作为 completion output；审批失败的部门 started/finished 是 null，只有 `decided_at`。
- 能避免上述风险的 skill 指导：critical-section 模式里“section 里的每个 Step，包括 handoff，都配 ExecuteFailure proceed-to 释放 Step”这一条。

15/15
