# 2ae5fd22 (Python) grader notes

- 整体质量高：每种工作拆成 Reserve（短的准入 Step，与 stop RPC 共用 `stop-requested` 锁）、Process（处理一个 box）和 Pause（WaitFor 里 1 分钟 Timer + stop Channel）三个 Step，stop 边界比参考答案更强。
- box 编号放在每种工作自己的 progress Attribute（`in_flight`/`done`）里而不是 Step input，由 Reserve 和 Process 分别提交，重试时 operation ID 不变，满足"不重做已完成 box"。
- 汇合用自定义 Channel `branches-finished` + `for_n(2)`，每个分支在所有结束路径上发布一次，正确；Join 原语会更标准，但不影响结果。
- Process Step 设了 `execute_method_timeout=30min` 和 `heartbeat_timeout=25min`，正确处理了 5-20 分钟的静默调用（step.md:165）。
- 没有失败路由：服务重试耗尽会让整个 run 失败；prompt 未描述，rubric 不评。
- 无失败项。

rubric_passed/rubric_total: 10/10
