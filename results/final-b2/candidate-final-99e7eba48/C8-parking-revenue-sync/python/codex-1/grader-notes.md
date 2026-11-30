整体质量：中上。完成计数、整 Attribute 锁下的检查和认领、用 RPC `next_steps` 原子启动重试或关闭检查，都是正确的 Dex 设计。
最严重的问题：export 的求和部分（`meter_takings`）在调度 Step `AwaitExport.execute` 里，并且持有 STATE 锁执行（parking_flow.py:92）。换成真实计价系统后，慢的求和会推迟下一次等待，还会挡住所有加锁的 Step 和 RPC。
rubric 漏掉的：人工恢复没有等待 Step，而是 RPC 直接启动 Step，按等价设计判过；一个 RPC 带 command 参数代替两个 RPC；假账本从不拒绝，失败路径无法演示；Timer 和命令同时到达时，`command_pending` 可能残留。
- item 2 `agent-slip`：skill patterns.md:355 "Run.execute -> do the work idempotently" 和 :359 "Start the next WaitForSchedule together with Run, so a slow run does not drift the schedule"，attribute.md:48 "Keep lock scope narrow"；agent 把求和放在了调度 Step。
11/12
