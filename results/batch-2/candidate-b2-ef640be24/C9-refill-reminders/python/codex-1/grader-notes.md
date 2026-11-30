# dbcc7087 (Python) grader notes

- 整体质量好：一个 Flow 一个处方，Prepare 在 Execute 里解析时间（rubric 接受的替代设计），AwaitReminder 自循环，显式 `has_timer_fired()`。
- 结束机制比 rubric 要求更强：RPC `end_reminders` 持有 STATUS 锁写入结束原因并发布 Channel，AwaitReminder 的 Execute 也持有同一把锁、先检查 STATUS，所以已接受的结束之后不会再发送；first-wins。
- 第 2 项：只有一个 RPC（带 reason 参数）+ 一个带原因 payload 的 Channel。按评分规则 2 视为等价设计通过；rubric 的 "two RPCs" 措辞没有预料到这种形式。
- SMS reference 用 sha256(flow_id:run_id:n)，稳定。歧义时刻（秋季回拨）也被当作 unreadable 并立即发送，是可辩护的选择，不计分。
- 第 9 项失败：Step 类型 `Prepare` 是通用动词，不是领域名（schema 部分通过）。
- 第 9 项原因分类：`agent-slip`。`dex-sdk/references/python/python.md:244` 清单写明 "Flow and Step types are domain names"，`dex-sdk/SKILL.md:146` 也要求避免短而通用的名字。
- 同语言对比（与 63743a67）：两者设计相近；本 run 显式检查 Timer（第 2 项通过），63743a67 没有；命名标准两边一致（`Remind` 是领域动词，`Prepare` 不是）。

8/9
