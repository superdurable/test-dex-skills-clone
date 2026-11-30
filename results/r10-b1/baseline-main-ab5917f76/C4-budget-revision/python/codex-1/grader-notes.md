# 1e846917 C4-budget-revision 评分笔记

- 整体质量高：一个 fork Step 发布唯一的 token，再用 `go_to_many` 并行跑每个部门的 `CheckApproval`；handoff（`AcquireSpreadsheet`）用 `for_one` 取 token。open、compute、save 是三个独立 Step，各自 `maximum_attempts=2`。所有出口都经 `publish_outcome` 一次 Execute 内同时归还 token 和发布结果，`PublishRoundReport` 用 `for_n(count)` 汇合。
- 失败路由设计得干净：`RecordFailure` 收到失败 Step 的原始 input（SDK `on_execute_failure_proceed_to` 的语义），靠 `stage` 字段区分是否持有 token。approval 阶段失败不归还 token，section 内的失败会归还，没有丢 token 或多发 token。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 未覆盖）：`AcquireSpreadsheet` 用的是默认 `StepOptions()`，没有设有限的 retry，exhausted 路由可能永远不会触发。它的 Execute 只写 Attribute，实际风险很低。
- 小问题：`heartbeat_timeout` 设成和 execute timeout 一样，但 Step 从不发 heartbeat，这个设置多余，不过无害。
- rubric 未覆盖的优点：start 用 `request_id` 加 `IdReusePolicy.DISALLOW`，重复启动是幂等的，换了请求内容会被拒绝；controller 的 `state` 子命令能读进行中的余额和当前持有 token 的部门；approval 失败也计入报告，保证 `for_n` 一定能等齐。
- rubric 未覆盖的风险：报告里 approval 失败的部门 `started_at`/`finished_at` 为 null，符合"未进入应用阶段"的语义，可以接受。
- 无失败项，无需引用 skill 指引。

rubric_passed/rubric_total: 14/14
