总体：Dex 设计质量高。单个 SendRefillReminder Step 循环到自身，RPC 与发送 Execute 共用 END_REASON 锁并在同一提交中写原因与 publish，发送前在锁内复查，结束后绝不再发；reference 稳定；重试耗尽转 RecordReminderFailure 继续节奏。
失败项 1：schedule.rs:8,46-47 自行加了“超过 366 天视为笔误”的业务规则，可读的远期时间会被立即发送并向药剂师显示 unreadable，同时违背首发时间与 unreadable 标志的真实性。
- 1: `skill-gap` — dex-app-builder/references/product-discovery.md:5 只说“Record reasonable defaults and continue”，没有说明默认规则不得推翻用户明确陈述的需求、不得把可读输入改判为不可读。
rubric 未覆盖（良好）：Execute 未调用 has_timer_fired，而是检查持久化 END_REASON，借共享锁同时关闭了“发送已决定后到达的 STOP”窗口，强于参考实现。
rubric 未覆盖（瑕疵）：工作区残留 sed 备份 src/reminders/flow.rs-E；dex-sdk 依赖未用 `=` 精确固定。
9 项中 8 项通过。
8/9
