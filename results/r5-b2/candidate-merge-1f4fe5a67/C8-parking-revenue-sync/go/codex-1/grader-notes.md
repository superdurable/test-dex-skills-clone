# 27f9f500 grader notes (C8, Go)

- 设计与参考不同但正确：单个协调 Step `scheduleExports` 是唯一的状态写者，循环等待 `AnyOf(Timer, booking-results, operator-commands)`；导出与失败结果通过 Channel 回报。按 skills（channel.md:28、step.md:71）只有获胜条件消费消息，所以不会丢结果。
- 锚定式计时（Anchor+6h，WaitFor 里用 `time.Until`）符合 rubric 的锚定方案；Timer 触发时导出和下一次等待在同一个 GoToMany 里启动。
- 失败决策由协调者串行处理，只有状态为 failed 时才生效，重复或过期命令被消费后忽略，不会残留去决定下一次失败：保证与参考的实例锁等价。
- 缺点（rubric 未覆盖）：所有操作合成一个通用 RPC `SubmitCommand`，违反 rpc.md:15 “RPC 名用具体动词+对象，不用通用名”；RPC 永远返回“accepted”，过期决策被静默丢弃，操作员只能再读状态确认；Go 类型名 `State`、`Command`、`Outcome`、`Job`、`Start` 偏通用；在 Flow 内加了 1000 次的上限，业务没有要求。
- WaitFor 用墙钟计算剩余时间，与 step.md:29 “WaitFor 保持确定性”略有张力，但目标是绝对时间，重复执行结果一致。
- 没有失败项。
- 12/12
