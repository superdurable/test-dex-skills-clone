# 7db806a2 (Rust) grader notes

- 整体质量很高：PlanFirstReminder 在 Execute 里解析时间并用 `flow_started_at` 算延迟（rubric 接受的替代设计），SendReminder 自循环，3 天是常量，测试用 `skip_timer` 而不是缩短间隔。
- 结束机制超出 rubric 要求：RPC 与发送 Execute 共享 END_REASON 锁，Execute 先检查持久化的结束原因再显式检查 Timer，已接受的结束之后不会再发送；controller 对 lock conflict 做有界重试，Flow 关闭后回读已有原因。
- 第 2 项：一个 RPC（EndReason 参数）+ 一个信号 Channel，按评分规则 2 视为等价设计通过；rubric 的 "two RPCs" 措辞没有预料到这种形式。
- 发送重试耗尽（6 小时）走 RecordSendFailure，记录失败并在下一个 3 天点用同一 reference 重试，行为合理。
- 解析器用 chrono-tz，DST 空档视为 unreadable，重复时刻取较早者，有单元测试。
- 没有 Dex 规则违反。rubric 没覆盖的加分点：集成测试覆盖 unreadable、first-wins、skip_timer 路径。
- 同语言对比（与 ee65ae29）：两者都用单 RPC + 共享锁；本 run 的 Step 命名全部是领域名，ee65ae29 有 `Initialize`/`Recurring`。

9/9
