# 48302962 C9-refill-reminders 评分笔记

- 总体：质量高。一个 Flow 一个处方，`ResolveFirstReminder` 在 Execute 里解析时间（rubric 接受的替代方案），`RemindPatient` 每轮 `AnyOf(END_SIGNAL.for_one(), Timer)` 并循环到自身；compile 与 `dexcli visualize` 均通过。
- 结束逻辑比参考更强：两个 RPC 写 `reminders-ended` 并发布 `end-signal`，且与发送 Step 共享 `ENDED` lock，Execute 检查持久化的结束原因，关闭了"已决定发送时 refill/STOP 仍会多发一条"的窗口；controller 对 `RpcLockConflict` 做有界重试。
- 最严重的 Dex 规则问题：无硬性违规。较弱点：首个 Timer 的 delay 在 WaitFor 里用 Worker 时钟 `SystemTime::now()` 计算（flow.rs:230），而不是 Context 的 `first_attempt_at`；skills 允许为计算 schedule 读时间，WaitFor 重试也会按绝对 due 重算，故不扣分。
- rubric 没覆盖的问题：Execute 重试耗尽后转到 `SkipUnconfirmedReminder`，下一条用新 reference，若超时其实已发出，`reminders-sent` 会少计（计入 `reminders-unconfirmed`），药剂师看到的"已发送数"可能偏低。
- rubric 没覆盖的问题：时区解析把 DST 间隙中的时间向后挪而非视为不可读，并允许秒和 `T` 分隔；属于未评分的边界语义。
- rubric 没覆盖的优点：`next_due` 用 `max(now)` 避免停机后的补发风暴；`reminders-ended`/`schedule` 让药剂师看到原因和原始输入。
- Channel 名 `end-signal` 稍泛，按 skills "Prefer Complete, Precise Names" 可改为 `reminders-ended-signal` 之类，但不构成失败。
- 无失败项，因此没有需要对应 skill 指导来避免的失败。

9/9
