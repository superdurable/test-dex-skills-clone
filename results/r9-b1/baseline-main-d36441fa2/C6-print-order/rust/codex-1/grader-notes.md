# C6-print-order / 0cd5d1da 评分笔记

- 整体质量高：Rust `PrintOrderFlow` 采用 Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`end_branch` 上报结果，`PackOrder` 用 `for_all_branches` 等待并从 `branch_results` 构建 summary 后 `graceful_complete`；compile 通过，`src/order.rs` 的 `dexcli visualize` 0 错误 0 警告（job.json 里 visualize=fail 只来自 `.local/dex-sdk-1.45.3` 下 SDK 源码自带的测试文件，与解答无关，故 objective 记为 pass）。
- 重试设计合理：Execute retry 1 小时 total_duration、10 分钟 method/heartbeat timeout；重试耗尽通过 `on_execute_failure_proceed_to(RecordRenderFailure)` 仍以 `Exhausted` 结束分支，保证 Join 能收齐，订单进入 `Failed` 状态。
- 状态读取用 `ORDER_STATE` Attribute（start 时 `initial_attribute` 设为 `Rendering`），controller 只用 `get_attributes`，无 RPC，符合需求。
- 最严重的 Dex 规则问题：无硬性违规。次要问题：`RenderPhoto.execute` 用 `SystemTime::now()` 与 `first_attempt_at()` 比较来重复实现 retry policy 已有的 1 小时窗口（order.rs:208-217），属于冗余的时钟判断；skills 允许"时钟与已存截止时间比较做校验"，但直接依赖 `RetryPolicy.total_duration` 更简单。
- Flow ID 用 `print-order-<sha256(order_id)>`，可推导但不可读，运维排查时不如直接用订单号；rubric 未要求可读性。
- 生产 Flow 中混入演示用 `retry_once_photo_id` 注入失败的开关（order.rs:111-118,243），属测试钩子进入流程代码，rubric 未覆盖。
- `PackOrder` 的结果数量校验失败时返回 `Err`，会按默认策略反复重试而非 force_fail，属于不可恢复条件，按 skills "deterministic, non-retryable condition 在 Execute 内处理" 的建议应直接 fail。
- rubric 未考察：失败路径（重试耗尽时订单状态）——本解答处理得比参考答案更完整，属加分项。
- 若遵循 skills 中 "Deadlines ... never re-derive remaining time from a stored timestamp" 的精神及 backend-implementation 对不可重试条件的建议，可避免上述两处次要问题。

11/11
