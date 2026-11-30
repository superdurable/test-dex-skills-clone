整体：单文件实现，三个 Flow（Submission、Account、Translation），提交、路由、25 并发、500 排队都做得对；关闭与再次打开的语义被 README 自行改写为“账户 Flow 永不结束、关闭只停调度、下一份文档把它重新打开”。
最严重的问题：关闭后 offer 不被拒绝，反而把 intake_open 设回 True（app.py:162,165），一份重试中的被拒文档就能让关闭失效；账户 run 永不结束，也不能开新 run（DISALLOW）。
rubric 漏掉的点：失败的翻译停在 WaitForRetry 并一直占着账户名额，直到运维 retry 或 stop；controller 的 `account` 查询会顺带启动账户 Flow；visualize 因单文件多 Flow 报 multiple_flows（拆文件即可）。
- item 4 失败：`agent-slip`。skills 的 Long-lived parent 骨架写明 sendRequest 在 intakeClosed 时 return false，关闭后的请求被拒绝、由调用方重投到新 run，且所有 worker 结束后 Flow 完成（dex-app-builder/references/core/patterns.md:207-231）。
- item 7 失败：`agent-slip`。Partitioning 骨架写明账户不在运行时 startFlow(reuse = allow if not running)，首个 Step 发布 start input（patterns.md:259-270）；代码用 DISALLOW。
7/9
