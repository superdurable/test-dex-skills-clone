# 34f2ebc6 / C2-stock-transfer 评分笔记

- 总体质量高：CheckStock 先只读查库存，四个 stage 各自一个 Step（1 小时 RetryPolicy + `on_execute_failure_proceed_to(BeginReversal)`），ReverseTransfer 1 天 retry，最后 `force_fail`；`status` Attribute 区分 in_progress / completed / refused / failed。compile 与 visualize 均 pass。
- 调用的是提供的 warehouse 服务（`warehouse.py`，httpx），没有自写 stand-in；reference 为 `{flow_id}:{stage}` 与 `{flow_id}:reverse:{stage}`，跨重试和 Worker 重启稳定；`services-summary.json` 无重复 apply、无多 reference。
- 用 `STAGE` Attribute 记录进度，只逆转已到达的 stage（含失败的那个 stage，以覆盖 timeout_after_apply），比参考答案的“全部 undo”更精确，且同样正确。
- 未发现严重的 Dex 规则违反。
- 小问题（rubric 未覆盖）：ReverseTransfer 在某个 undo 失败后仍继续 undo 更早的 stage（`transfer_flow.py:183-186`），重试时才补做失败的那个；最终状态正确，但部分失败期间逆序不严格，可能出现源仓已加回、目标仓未扣回的短暂双计。
- 小问题：`BeginReversal`、`ReverseTransfer`、`RecordFailure` 的 `dex:group` 都标为 "Move stock"，FDG 分组不够准确（不计分）。
- 小问题：controller 的 `request_id` 只由 payload hash 得出，不含 transfer ID（`controller.py:59-60`）；按 Flow ID 去重时无影响，不计分。
- 股票检查服务长期不可用时走 RecordFailure 记为 failed（而非 refused），合理，因为没有任何改动。
- 用 heartbeat 值跳过已确认的 reversal 是优化；即便丢失，稳定的 reversal reference 也保证不重复 apply。
- Rubric 没有检查逆转部分失败时的顺序，也没有检查 status 初值是否在 start 时就可读（本解在 start options 里设了 in_progress，是加分点）。

14/14
