# C4-budget-revision / b5ce7fe9 评分笔记

- 整体质量高：compile 与 `dexcli visualize` 均 pass、无 diagnostics；Flow 结构清晰，每个 Step 有 `dex:group` 与 `dex:explanation`，controller 有 start/status/wait 三条命令，StartFlow 用 RequestID 和 IDReuseDisallow 做幂等。
- 关键设计与参考不同：没有用 token Channel 做 critical section，而是“单消费者队列”：check 分支把结果 Publish 到 `approvalResults`，唯一的 `takeNextAdjustment` 用 `ForOne` 取一个，走 open/compute/save，只在终止出口（save 成功、withdraw、`recordApplicationFailure`）再调度下一个消费者。结构上保证同时最多一个 adjustment 在 section 内，且满足 skill 的 “One active consumer per Channel at a time”，因此按评分规则 2 视为同等保证的正确替代。
- 失败路径完整：open/compute/save 都有 `MaximumAttempts: 2` 和 `ProceedToOnExecuteFailure(recordApplicationFailure{}, nil)`；SDK v1.45.16 `options.go:93` 说明恢复 Step 拿到同一个 typed input，`Stage` 字段在 GoTo 前已设好，所以 failed 记录的 department/index 正确。check 失败也进队列，由消费者计数，报告覆盖每个 adjustment。
- 最严重的 Dex 规则问题：无。小问题：join 依赖 `Progress.Finished` 计数，只有单消费者链路改写它，正确但比 Channel `ForN` 更依赖“只有一条链”的隐含不变量（flow.go:380 注释说明了这一点）；报告只放在 Attribute，`GracefulComplete(nil)` 没有 completion output，但 rubric 8 允许 Attribute。
- rubric 漏掉的点（好）：保存后把新余额带入 Progress，下一次 open 读最新余额，真正体现“基于上一个保存的预算计算”；approval 失败也有恢复路由。rubric 漏掉的点（中性）：rubric 13 的“token Channel 只带 token”在此设计中不适用；rubric 未检查 check 失败的处理。
- 若按 skill 的 Critical section pattern（handoff Step 取唯一 token，所有出口归还）写会更贴近参考，但当前设计没有违反任何 skill 规则，无需扣分。
- 14/14
