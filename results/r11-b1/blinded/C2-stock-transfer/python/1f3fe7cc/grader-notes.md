# 1f3fe7cc / C2-stock-transfer 评分说明

- 总体质量高：五个 Step 线性链（CheckStock + 四个阶段），每个阶段独立 `RetryPolicy(total_duration=1h)` 并以 `on_execute_failure_proceed_to` 路由到按阶段划分的 reversal Step；reversal 用 `total_duration=1 day`，再耗尽时进入 `ReversalIncomplete` 标记 failed 并提示人工跟进。
- 幂等引用：`<transfer_id>:<stage>` 与 `<原引用>:undo`，transfer_id 即 Flow ID，跨重试和 Worker 重启稳定，每个操作唯一。
- reversal 先撤销失败的阶段本身（覆盖"已生效后超时"的情况），再按逆序撤销更早阶段；依赖 `reverse_operation` 对未生效的原引用是 no-op（与参考答案同一设计，已在 warehouse_system.py 写明契约）。
- 状态：`transfer-status` Attribute 在启动时通过 `StartFlowOptions.with_attribute` 置为 `in_progress`，Step 写入 completed/refused/failed；controller 用 `client.get_attributes` 读取，四种状态可区分。refused 走 `graceful_complete`，failed 走 `force_fail`，运行状态本身也能区分。
- 已对照已发布 `dex-python-sdk==1.45.17` 源码核对 `RetryPolicy.total_duration`、`on_execute_failure_proceed_to`、`Attribute.set`、`with_attribute`、`get_attributes`、`start_flow` 均存在且用法正确。
- 最严重的 Dex 规则问题：无。没有时钟或随机数进入 Step 决策，外部调用都只在 Execute 中。
- rubric 未覆盖的加分项：CheckStock 失败（系统 1 小时不可用）路由到 `FailWithoutReversal`；启动用稳定 `request_id`（transfer_id + 请求摘要）加 `ignore_already_started=True` 去重重试的启动，并检测同 ID 不同请求；附带基于真实 server 的测试。
- rubric 未覆盖的小问题：reversal 进行中 status 仍显示 `in_progress`（`progress` 字段也未反映"正在撤销"），员工无法从 status 区分"正在回滚"；refused 路径还附带了 quantity<=0 / 同仓库的校验，属合理扩展。
- 无失败项，因此不需要指出哪条 skill 指引能避免失败。

14/14
