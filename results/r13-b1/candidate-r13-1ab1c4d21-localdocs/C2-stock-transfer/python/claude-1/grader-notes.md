# 227ae85a / C2-stock-transfer 评分说明

- 总体质量高：`TransferFlow` 先 `CheckStock`，再四个阶段各占一个 Step，每个 Step 的 `RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to(Compensate)`；`Compensate` 按倒序对四个阶段都发 reversal（1 天预算），最后 `force_fail`。
- 调用的是真实的 provided warehouse service（`warehouse_api.py`），没有自己写 stand-in；reference 是 `<transfer_id>:<stage>` / `<transfer_id>:reverse:<stage>`，跨重试和 Worker 重启都稳定；`services-summary.json` 里 `applied_more_than_once` 和 `several_references` 都是空的，日志里 timeout_after_apply 后的重试都显示 duplicate。
- 状态：`in_progress` 由 controller 在 `StartFlowOptions.with_attribute` 里写入（已核对 dex-python-sdk 1.45.17 有这个 API），`refused`/`completed`/`failed` 由 Step 写入；refused 用 `graceful_complete` 结束，属于 rubric 允许的写法。
- 没有违反 Dex 规则的地方。没有 WaitFor，Step 里也不用时钟或随机数；Attribute 都声明在 persistence schema 里。
- rubric 没覆盖、但做得好的地方：`CheckStock` 的读请求同样有 1 小时重试，耗尽时走 `FailWithoutChanges`（标记 failed，什么都不改）；reversal 1 天预算耗尽后走 `ReversalIncomplete`，留下 `reversal-incomplete` 让人工对账；start 用稳定的 `request_id` 加 `ignore_already_started`，重复请求不会再起一个 run。
- 小问题（不扣分）：重试预算可以用环境变量 `STAGE_RETRY_SECONDS`/`REVERSAL_RETRY_SECONDS` 覆盖，在 import 时读取，默认值符合需求；如果不同 Worker 的环境变量不一样，Step 选项就会不一致，最好只在测试里用。状态值用的是 `in_progress`（下划线），和题目里的字面写法不同，不影响区分。
- Flow ID 直接用 transfer ID，没有加前缀；transfer ID 被复用时，新的 run 会用同一组 operation reference，被服务当作重复请求。题目没有要求这点，rubric 也没有覆盖。
- 没有失败项，所以不需要点名对应的 skill 指引。

rubric_passed/rubric_total: 14/14
