# 36fcef54 (Python) grader notes

- 总体：顶层 Grading Flow + 单一 DispatchSheets 调度，STATE 锁保证 2,000 上限与计数，forceCompleteIfChannelsEmpty 结束正确；两个 Flow 放一个文件，visualize 报 multiple_flows。
- 最严重问题：ScoreSheet 没有为一小时的评分调用设置 execute/heartbeat timeout（默认 heartbeat 很短），也没有失败路由、子 Flow timeout 或 reconcile Timer。真实评分会反复超时直到 Flow 失败，槽位永久占用，session 永不结束（README 承认需人工修复）。
- 未使用的 RESULT/SEEN 等在 visualize 中报 unused_resource，仅为分析器提示。
- rubric 未覆盖：regrade 只允许在 session 完成后，且不受 10 的许可限制。
- 失败项 1 原因：agent-slip。core/step.md:166 明确要求一次长时间静默调用的 heartbeat timeout 至少等于 method timeout，ScoreSheet 却用默认值，真实的一小时评分会必然失败；core/flow.md:111 也要求给每个子 Flow 设 Flow timeout。
- 次要因素（不改变分类）：core/flow.md 的 reconcile 规则只针对被停掉的子 Flow，没写子 Flow 自己失败时不会上报。
- rubric_passed/rubric_total: 8/9
