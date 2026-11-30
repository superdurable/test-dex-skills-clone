# C2-stock-transfer / e4a4e959 评分说明

- 整体质量高：CheckStock 作为起始 Step 先检查库存，不足时设 `refused` 并 graceful_complete。四个阶段各自是独立的 Step，每个 1 小时 retry（`total_duration=1h`，最大间隔 1 分钟），用 `on_execute_failure_proceed_to` 进入逆序撤销链；撤销链从失败的阶段本身开始（考虑了"超时但已生效"），每个 undo 重试 1 天，最后 MarkFailed `force_fail`。
- 引用 `<flowId>/<stage>` 与 `<flowId>/<stage>/reverse` 在重试和 Worker 重启之间稳定，每个操作各不相同；`execute_durability=SYNC` 也合理。
- 状态用 `transfer-state` Attribute（status/stage/detail/reversal_incomplete），已声明在 PersistenceSchema 中，refused 与 failed 可区分；controller 用派生 Flow ID 启动，配合 `request_id` + `ignore_already_started` 让重复启动挂到同一个 run，读取用 `get_attributes`。
- 已对照 dex-python-sdk 1.45.17 源码核对：`on_execute_failure_proceed_to` 的目标在 options 为 None 时使用目标 Step 自己的 `get_step_options()`，所以 undo Step 的 1 天预算和它们自己的失败路由都生效；`IdReusePolicy.DISALLOW`、`StartFlowOptions.with_attribute`、`get_attributes` 都存在。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 没覆盖）：(1) 假仓库的撤销接口只收撤销引用（`.../reverse`），原操作引用要靠字符串约定推出，不像参考答案那样显式传入 applied reference；"撤销从未发生的操作是 no-op"这个假设只写在 docstring 和 README 里，没有落实在接口上。(2) 每个 undo Step 各有 1 天预算，整个撤销最长可能接近 4 天，与"撤销最多试 1 天"字面上有偏差（rubric 接受拆分方案，所以不扣分）。(3) CheckStock 重试耗尽时走 MarkFailed，detail 写的是"所有已完成的阶段已撤销"，对一次什么都没改的失败来说文案有误导。(4) `request_transfer` 返回的是 run ID 而不是 Flow ID（读取时用派生 ID，不影响）。
- rubric 漏掉的加分项：考虑了撤销本身耗尽后的 `reversal_incomplete` 标记、重复启动去重、请求校验（数量 ≤ 0、源和目的相同）。
- visualize 报 `unused_resource` warning 是因为 Attribute 通过 `_set` helper 间接访问，属分析器误报，不影响正确性。
- 没有失败项，不需要指出对应的 skill 指引。

rubric_passed/rubric_total: 14/14
