# C2-stock-transfer / ce19c09b 评分说明

- 总体质量高：Java 1.45.2 SDK，编译与 `dexcli visualize` 均通过。CheckStock 先只读检查，四个阶段各占一个 Step，阶段重试 1 小时、撤销重试 1 天，耗尽后经 `onExecuteFailureProceedTo` 进入 BeginReversal / ReverseTransfer / ReversalExhausted。
- 幂等引用为 `flowId/stage/apply` 与 `flowId/stage/reverse`，跨重试和 Worker 重启稳定、每个操作不同；`reverseIfApplied` 以原引用"关闭并撤销"，还能处理超时后迟到的 apply，比参考答案更严谨。
- 状态用 `state` Attribute（status + stage + reversal），启动时通过 `addAttribute` 写入 IN_PROGRESS，REFUSED 与 FAILED 可区分；还区分了"撤销完成"与"撤销未完成"，以及检查库存本身耗尽重试的 FAILED。
- 控制器用派生 Flow ID、`IdReusePolicy.DISALLOW` + 由请求内容哈希得到的 `requestId` + `ignoreAlreadyStarted`，重复提交可去重，超出题目要求。
- 最严重的 Dex 规则问题：无硬性违规。`withinBudget` 在 Execute 里用 `Instant.now()` 与 `getFirstAttemptAt()+budget` 比较（StockTransfer.java:304-312），和 retry totalDuration 的截止点相同（都从首次尝试算起），不会推迟截止时间，属于结果等价的时钟用法；只有 Worker 与 server 时钟偏差时才可能略微提前，且这段守卫是多余的，可以去掉，直接依赖 retry policy。
- ReverseTransfer 在某个撤销暂时不可用时会继续撤销更早的阶段（StockTransfer.java:258-264），因此撤销顺序可能暂时不是严格逆序（例如出库记录先删、扣减后撤）。最终状态正确，评分按 pass 处理；rubric 没有考察这种"跳过后继续"的顺序问题。
- rubric 未覆盖的优点：失败阶段本身也被撤销（应对"超时但已生效"），撤销引用会封住原引用，防止撤销后迟到的 apply 生效。
- 无失败项，因此没有需要对应的 skill 指引；时钟守卫这一点，SKILL.md 关于 retry total duration 从首次尝试算起、由引擎强制的说明已经足以让它省掉。
- 14/14
