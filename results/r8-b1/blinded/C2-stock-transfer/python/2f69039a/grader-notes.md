# 2f69039a / C2-stock-transfer 评分说明

- 整体质量高：`CheckStock` 先查库存，四个阶段各占一个 Step，各自有 1 小时 `RetryPolicy(total_duration)` 和 `on_execute_failure_proceed_to(Rollback)`；`Rollback` 重试 1 天，按倒序撤销，结束时 `force_fail`。
- 已对照已发布的 `dex-python-sdk==1.45.17` 源码核对 API（`start_flow`、`get_attributes`、`StartFlowOptions.with_attribute`、`RetryPolicy` 字段、`on_execute_failure_proceed_to` 会把原输入传给 fallback），全部正确；compile 和 visualize 都通过。
- 没有发现严重的 Dex 规则违规。外部调用都在 `execute` 中，引用 `transfer_id:<stage>` 和 `transfer_id:<stage>:reverse` 在各次重试之间稳定、且每个操作各不相同，没有用时钟或随机数。
- 比参考答案更好的地方：`Rollback` 撤销到 `STAGES_DONE+1`，覆盖了“调用已生效但超时”的那个失败阶段（依赖 `warehouse_api.py:6` 写明的“撤销未执行的引用是 no-op”契约）。
- 比参考答案更好的地方：`TRANSFER_STATUS` 启动时就用 `with_attribute` 设为 `in_progress`；还处理了库存检查本身 1 小时都不可用的情况（`MarkFailedUntouched`），以及撤销 1 天仍失败的情况（`RollbackAbandoned`）。
- 小问题（不计分）：`STOCK_CHECKED` 写入后从没读过，是多余的状态；`Rollback` 把四个撤销放在一个 Step 里，中途失败时重试会重复前面的撤销，但都有幂等引用，所以安全（属于可接受的设计）。
- 小问题（不计分）：`start_transfer` 同时设置 `ignore_already_started=True` 和捕获 `FlowAlreadyStartedError`，语义依赖服务端对不同 `request_id` 的处理，不够直观。
- 评分标准没有覆盖的点：撤销契约（撤销从未执行过的引用是 no-op）是解答自己补充的假设；需求原文没有承诺这一点。真实系统如果不满足，第 5 项的安全性就靠不住。
- 没有失败项，所以不需要指出哪条 skill 指导本可以避免失败。

rubric_passed/rubric_total = 14/14
