# f9453f46 (Java) grader notes

- 总体：顶层 GradingJob + 单一 DispatchSheet 调度，限 10、2,000 上限（state 锁）、forceCompleteIfChannelsEmpty 结束都正确；代码极度压缩，可读性差。
- 最严重问题：子 Flow 失败或超时不会上报。ScoreSheet 3 次失败后 Flow 直接失败，Flow timeout 3h 还短于 4h 重试预算；session 没有 reconcile Timer，槽位永久占用，session 永远不会结束（item 1）。
- 次要：所有 admitted 编号放在一个 state Attribute 的 Set 里，随 session 无界增长（README 自己也承认）；锁冲突直接抛给调用方，没有映射为 "send again later"（rubric 允许）。
- rubric 未覆盖：regrade 用新 Flow ID，绕过了 10 的许可限制（README 已声明）。
- 失败项 1 原因：skill-gap。dex-app-builder/references/core/flow.md "Child jobs with their own identity"（:82-118）的子 Flow 骨架没有失败恢复路线，reconcile 规则（:112-118）只针对被 StopFlow 停掉的子 Flow；没有写明子 Flow 自己失败（重试耗尽）或 Flow 超时时不会上报，父 Flow 必须用失败恢复 Step 上报或用 reconcile Timer 读取终态，否则槽位永久占用。
- rubric_passed/rubric_total: 8/9
