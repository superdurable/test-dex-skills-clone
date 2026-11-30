# 8afddf7b / C17-survey-fieldwork 评分笔记

- 总体：结构清楚、简洁。`FieldworkFlow` 是顶层 Flow，Flow ID 就是 fieldwork number；Execute 里用稳定 Request ID 启动；用 durable Timer 轮询真实 panel 服务；study 靠报告 Channel 加 reconcile Timer 统计终态；quick study 先调 panel stop 再调 stop RPC。没有锁，所以不存在持锁调用的问题。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（item 1）：`StartFieldworks` 收到 `FlowAlreadyStartedError` 后直接 "join" 已有的 run（study_flow.py:73-74），不检查持久化的业务身份，也没有 rejected admission 状态。别的团队或别的 study 用同一个号码启动的 run 会被计入 quorum，quick study 关闭时也会被停掉。另外 `FW-{study}-{panel}`（models.py:13）没有长度前缀，(`A-B`,`C`) 和 (`A`,`B-C`) 会撞号，让这个问题更容易触发。
- item 3：`handle_timeout` 返回 `go_to(ReportOutcome)`，`ReportOutcome` 再 `graceful_complete`。按 SKILL.md:194，这个 GracefulComplete 要等仍在运行的 `AwaitFieldwork` 轮询循环结束，正是 rubric 点名的失败写法。而且那一轮轮询读到 `stopped` 后会把 `RESULT` 从 `timed_out` 改写成 `stopped`。
- rubric 没覆盖的点：study 启动的 Request ID `study-start:{number}` 没有绑定完整请求，同一个号码的不同请求会被静默当成同一个 study；`Runtime` 在构造之后才赋值 `client`，属于构造后注入（reference 用的是 provider）；`_reconcile` 遇到 StopFlow 以 completed 方式结束、又没有 `RESULT` 的 run 时一直返回 None，full study 可能永远不关闭（边缘情况）。
- 做得好、rubric 没加分的点：panel 的 start reference 用 `flow_id:run_id`，重试 run 会重新启动 panel，services log 里 FW-2002-b 的两个 reference 就是这样来的；"start 之前先 stop" 的情况由 stop Channel 处理。
- 能避免失败的 skill 指引：item 1 → `references/core/flow.md` 第 95-116 行（"Catch the typed already-started error ... claim that run only when its stored business identity matches"，以及 rejected child 的处理）；item 3 → `SKILL.md` 第 194 行（GracefulComplete from it waits for every other active Step）和 `flow.md` 第 128 行（timeout handler 记录结果后要 force-close）。

7/9
