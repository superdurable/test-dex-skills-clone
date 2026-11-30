# 687fe667 / C9-refill-reminders 评分笔记

- 总体质量高：compile 与 `dexcli visualize` 均 pass。采用 skills 中的 "locked stop" 设计：`AwaitReminder` 在与 `end_reminders` RPC 共享的 `END_REASON` 锁下决定是否发送，SMS 调用放在下一个不持锁的 `SendReminder` Step，符合 rubric 第 2 项设计 (2)。
- Execute 先查 `END_REASON`，再显式检查 `has_timer_fired()`，没有把"无 Channel 结果"当成 Timer 触发。SMS reference 由 `sha256(flow_id)` 加 occurrence 构成，occurrence 固定在 Step input 里，重试时不变。
- 无法解析的时间走 rubric 认可的替代方案：先在 Execute 里解析，失败时设 `first_time_unreadable` 并立即发送。本地测试了 `Europe`、`../x`、`2026-02-30`、DST 跳过时刻等输入，都返回 None，不会抛出未捕获的异常。
- 没有发现违反 Dex 规则的问题。WaitFor 只读 Attribute 和时钟，skills 的 "Fine" 一节明确允许读时间来算 schedule。controller 对 `RpcLockConflictError` 做有界退避重试，Flow 结束后的 refill/STOP 改为读状态返回。
- 小问题（rubric 未覆盖）：秋季 DST 回拨时重复出现的本地时间（fold 歧义）被当作不可读，于是立即发送并置 flag，参考答案则取较早的时刻。这一年只有一小时会碰到，属于业务边界选择。
- 小问题：`AwaitReminder` 的 `execute_retry` 上限是 3 次 / 10 秒，且没有失败路由；`raise RuntimeError` 这条分支在正常情况下走不到，所以只是理论风险。
- rubric 遗漏：第 2 项要求"两个 RPC"，解答用一个带 reason 参数的 RPC 加一个 Channel，reason 和 publish 原子写入，判为等价通过。rubric 没有奖励两个加分点：controller 用完整请求派生 Request ID 并配 `DISALLOW`，以及 RPC 幂等、首个结束原因优先。
- 无失败项，因此没有需要对应的 skill 指引。
- 9/9
