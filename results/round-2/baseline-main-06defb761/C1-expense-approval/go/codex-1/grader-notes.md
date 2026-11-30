# d3817bb5 评分笔记

- 整体质量：业务行为基本正确，但机制非常规。经理等待 Step 只等 Timer；决定 RPC 校验后直接返回 `NextSteps`（reimburse 或 finishRejected），并 `CancelSteps(awaitManager, awaitDirector)`。director Step 等待一个从不发布的 `hold` Channel，只靠 RPC 取消它。
- 失分（14）：WaitFor 用 `time.Until(FlowStartedAt+72h)` 按墙钟计算 Timer 时长（workflow.go:96）；RPC 用 `time.Now()` 判断经理决定是否仍有效（:143）。业务判断依赖 Worker 时钟（README 自己也写了“时钟必须同步”），违反“WaitFor 确定性”和“用 FlowStartedAt 而不是 time.Now()”。
- 最严重的 Dex 规则问题：同上，时钟驱动决策。Timer 已经持久且有锁保护，RPC 里的墙钟检查是多余且有风险的第二套期限。
- rubric 未覆盖：`hold` 是一个永不发布的 Channel（死等待），`dexcli visualize` 报 `unreachable_step` 警告（finishRejected 只能由 RPC 移动到达），objective visualize 为 fail；控制器要求调用者为每个决定提供 RequestID，处理得当。
- 可避免失败的 skill 指引：step.md “WaitFor … Keep it cheap, deterministic, and safe to repeat”；go/primitives.md “Use ctx.FlowStartedAt(), not time.Now()”；用 `AnyOf(decisionChannel.ForOne(), Timer(3 days))` 的标准延迟选择模式即可避免。

15/16
