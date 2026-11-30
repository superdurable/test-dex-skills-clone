# 8168254a / C2-stock-transfer 评分说明

- 总体质量高：四个阶段各自一个 Step，每个都配 1h `total_duration`，失败经 `HandleWarehouseFailure` 路由到 `ReverseTransfer`（重试 1 天），再路由到 `RecordIncompleteRollback`；refused 用 `graceful_complete` 加状态，failed 用 `force_fail`；controller 用 `start_flow` 和 `get_attributes` 读同一个 Flow ID。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`require_retry_time`（transfer_flow.py:53-55）在 Step 代码里用 `datetime.now()` 自算截止时间。`ReverseTransfer` 在撤销循环内部（:89）调用它，若一次在预算内开始的 attempt 跨过截止点，会在两次 undo 之间中断，记成 rollback incomplete，库存只撤销了一部分。这正是 item 13 判 fail 的"截断正在运行的 attempt"。
- 前向 Step 的守卫只在 attempt 开头检查，锚定 Dex 给的 `first_attempt_at`，与重试预算等价，按 clock judgment 只记录不扣分；但它与 SDK 说明的"预算到期前已排期的重试可以在到期后开始"相冲突，属于冗余逻辑。
- rubric 没覆盖的优点：撤销包含失败的那个阶段并沿用原 reference，README 写明了 warehouse 的"撤销或 fence 迟到的前向操作"契约，能处理超时后已生效的情况；start 用输入哈希作 `request_id` 并设 `IdReusePolicy.DISALLOW`，重复提交去重、冲突提交报错；回滚预算耗尽另有 `RecordIncompleteRollback` 记录不完整状态。
- rubric 没覆盖的小问题：检查库存失败 1 小时也记为 failed（合理但未区分原因字段之外的状态）；`reference` 用 `:` 拼接，传给检查库存的读操作也带 reference，无害。
- 可避免失败的 skill 指引：dex-app-builder `references/core/patterns.md`（约 458 行）"等待上限来自 Step options，由 Dex 执行……Step 代码从不计算截止时间"；以及 `references/core/step.md` 的 retry total duration 说明（在 attempt 失败后才检查，不结束运行中的 attempt）。遵守后删除 `require_retry_time` 即可通过 item 13。

rubric_passed/rubric_total: 13/14
