# f9db4522 grader notes (C8, Python)

- 设计与参考不同但正确：失败后不留等待 Step，失败记录在加锁的 `agreement-state` 里并 DeadEnd；操作员决策 RPC 在同一把 `STATE` 锁下检查 `status=='failed'`，然后用 RPC `next_steps` 重新启动 `BookExport`（retry），或标记 skipped 并启动 `FinishAgreement`。skills step.md:84/90 明确说没有活动 Step 的 Flow 会一直运行、可由 RPC 推进，所以这个方案成立，而且原子认领比参考更简单。
- 锚定式计时（`due` 是绝对时间，WaitFor 计算剩余时间），Timer 触发时导出和下一次等待在同一个 go_to_many 里启动，不漂移。
- 小问题（rubric 未覆盖）：run-now 和 skip 共用一个 Channel；最后一个 slot 前可能同时接受两条 now 命令，多出的那条永远不会被消费；外部服务写成模块级函数，没有注入；在 Flow 里加了 1000 次的上限，业务没有要求。
- 没有失败项。
- 12/12
