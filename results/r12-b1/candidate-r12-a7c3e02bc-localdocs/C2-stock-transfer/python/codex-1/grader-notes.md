# 3962fcf3 / C2-stock-transfer 评分笔记

- 整体质量高：检查库存为起始 Step，四个阶段各自一个 Step，每个阶段 `RetryPolicy(total_duration=1h)` 并用 `on_execute_failure_proceed_to(BeginRollback)` 路由到撤销；撤销 Step 1 天预算，耗尽后进 `RecordIncompleteRollback`，状态 `failed` 并标 `rollback=incomplete`。
- 引用设计正确：`{flow_id}/{stage}` 与 `{flow_id}/{stage}/undo`，Flow ID 由 transfer ID 派生且 `IdReusePolicy.DISALLOW`，跨重试和 Worker 重启稳定、每个操作不同。
- 撤销覆盖"失败阶段本身"（可能超时后已生效）和之前的所有阶段，倒序执行；`reverse_operation` 同时带原引用，未生效时取消原操作，等价于参考答案的"no-op undo"设计，并在 README 写明了对仓库系统的原子去重前提。
- 状态用一个 dataclass Attribute（`transfer-state`），在 `StartFlowOptions.with_attribute` 初始化为 `in_progress`，refused 与 failed 可区分；controller 用 `get_attributes` 读取。
- 拒绝转账用 `graceful_complete` + `refused` 状态，属于 rubric 允许的替代方案。
- 无明显 Dex 规则违规；无时钟或随机数，副作用只在 Execute。
- rubric 未覆盖的加分点：启动时 `request_id` 用输入哈希去重、`ignore_already_started`；检查库存失败有单独的失败路由 `FailStockCheck`；撤销状态区分 completed/incomplete。
- rubric 未覆盖的小问题：`BeginRollback` 是一个只写 Attribute 的额外 Step，可以并入撤销 Step；`heartbeat_timeout` 与方法超时相同且处理器不发心跳，设置冗余；`CheckStock` 给只读查询也传了 reference，无害。
- 未发现失败项，因此没有需要对应 skill 指引的缺陷。

rubric_passed/rubric_total: 14/14
