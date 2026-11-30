# ece09514 / C4-budget-revision 评分笔记

- 总体质量：高。结构与参考答案一致：`StartRound` 发一个 token 并 `go_to_many` 出每个部门的 `CheckApproval` 加 `CollectOutcomes`；`EnterRevision` 用 `TOKEN.for_one()` 交接；open/compute/save 三个独立 Step，各自 `maximum_attempts=2` 并 proceed-to `RevisionFailed`；obsolete 在 compute 里记录 withdrawn 并还 token 后 `dead_end`；`DONE.for_n(count)` 汇总后 `graceful_complete`，报告同时写入 `REPORT` Attribute。compile 和 visualize 均通过，无诊断。
- 最严重的 Dex 规则问题：无。已核对 SDK 1.45.17 中 `Context.recovery_error`、`Channel.results`、`AsyncClient.wait_for_flow`/`get_attributes` 均存在；heartbeat_timeout 等于 method timeout，符合 step.md "单次静默调用把 heartbeat timeout 提到至少 method timeout" 的规则。
- 亮点（rubric 未覆盖）：余额放在 `BALANCE` Attribute，`SaveSheet` 在同一 Execute 里写余额并还 token，原子提交，保证下一个调整读到上一次保存的结果；start 用确定的 `request_id` + `ignore_already_started`，round ID 不可复用；controller 做了输入校验。
- 小瑕疵（不扣分）：fake spreadsheet/approval 逻辑直接内联在 Step 里，没有单独的 fake 函数；approval 永远通过，`ApprovalFailed` 的 started 为空字符串；`wait_for_flow(timeout=24h)` 是服务端 long poll，遇到 `LongPollTimeoutError` 没有重试循环。
- `EnterRevision` 也挂了失败路由（Execute 实际不会失败），符合 rubric 第 4 条"handoff 若可能失败也要路由"的从严读法。
- 无失败项，无需引用额外 skill 指导。

14/14
