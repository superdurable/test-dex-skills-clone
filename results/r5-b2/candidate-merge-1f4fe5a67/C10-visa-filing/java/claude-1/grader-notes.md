整体：Java，结构清楚：提交 Execute + 5 次重试 + ExecuteFailure 恢复；轮询 Step 在一次 Execute 内循环并在每次变化时返回提交；3 天 watchdog Timer 从提交开始计时；14 天 Flow timeout handler 完整。
最严重的 Dex 规则问题：watchdog 与写结果的轮询 Step 没有共享 Attribute lock（轮询 Step 不加锁，直接写 check-status/application-status），Timer 与批准同时发生时 watchdog 可能读到旧状态并先发出 check overdue 的员工通知。
其次：门户状态查询没有单次调用超时。
rubric 未覆盖：controller 用空 token 从 retained head 读 Stream，晚到的查看者会在快照后短暂看到旧状态回放（不判失败）；轮询 Step 的 3 次重试没有失败路由。
- item 2 失败，agent-slip：core/patterns.md:337「Never: Call an external system without its own timeout」，java/primitives.md:540「calls the provider with its own timeout」。
- item 4 失败，agent-slip：core/patterns.md:321 要求 watchdog 与记录结果的 Step 声明同一个 Attribute lock，并在锁内读状态后才判 overdue；patterns.md:328「Commit locked results in a short following Step」。
9/11
