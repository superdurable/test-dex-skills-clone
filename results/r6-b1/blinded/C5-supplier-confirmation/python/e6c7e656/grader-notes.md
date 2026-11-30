# e6c7e656 / C5-supplier-confirmation 评分备注

- 整体质量：高。单个 `AwaitResponse` 用 `Wait.any_of(CONFIRMATIONS, DECLINES, CANCELLATIONS, Timer 48h)` 实现 deferred choice，确认排在拒绝之前；买方取消是同一个 `any_of` 的第四个成员，没有用 `StopFlow`。compile 和 `dexcli visualize` 都通过，无诊断。
- 结果同时写进 `OUTCOME` Attribute 和 `graceful_complete` 输出；controller 用 `client.get_attributes` 读取，RPC 只返回 "submitted"，不把 RPC 成功当作结果。
- 关闭后的 RPC 捕获 `FlowClosingError` / `FlowNotActiveOrNotFoundError`，并回报保留的结果。start 用订单号做 Flow ID，加稳定 `request_id` 和 `IdReusePolicy.DISALLOW`。
- 最严重的 Dex 规则问题：无。小瑕疵：Execute 先查 Channel 结果、最后查 `has_timer_fired()`，和 rubric 写的顺序相反；因为 AnyOf 只有赢家消费消息（skills `core/step.md:72`），行为等价，判通过。
- 小瑕疵：Timer 加了 `condition_id="deadline"`，但没有 `skip_timer` 用它；Python primitives.md 建议 `any_of` 里的 Condition 不命名。不影响正确性。
- rubric 没覆盖的优点：README 说明了"提交不等于被接受"的语义、note 长度校验、fixed 函数以 order_id 作幂等标识。
- rubric 没覆盖的不足：controller 没有提供等待完成的调用（`wait_for_flow` / `get_flow_result`），只能轮询 Attribute，rubric 允许这样做。买方取消和超时都记为 "cancelled"，只靠 note 区分，属于可接受的替代方案。
- 没有失败项，不需要额外的 skill 指引。

13/13
