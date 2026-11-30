# 07d95e00 (TypeScript) grader notes

- 总体：顶层 Grading Flow + DispatchSheet 调度，counts 锁保证限 10 与 2,000 上限，forceCompleteIfChannelsEmpty 结束正确；两个 Flow 放一个文件，visualize 报 multiple_flows。
- 最严重问题：MonitorGrading 在 Execute 里用 client.waitForFlow 阻塞等待长达一小时，子 Flow 未完成就抛错；重试耗尽后整个 session Flow 失败（README 明说），剩余排队的 sheet 都不会再评分。
- 每个在评分的 sheet 占用一个 Worker 任务长达一小时，没有 reconcile。
- rubric 未覆盖：regrade 仅在 session 完成后允许，不受 10 的限制。
- 失败项 1 原因：agent-slip。core/flow.md:107 要求持久接收结果，:109 要求父 Flow 为每个子任务分别记录 outcome 和 terminal status；core/subflow.md 写明子 Flow 失败时由父 Flow 决定业务结果。代码却把子 Flow 失败变成 session 失败。
- rubric_passed/rubric_total: 8/9
