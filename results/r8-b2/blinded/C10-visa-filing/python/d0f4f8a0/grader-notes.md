# C10-visa-filing / d0f4f8a0 评分笔记

- 整体质量较好：提交用 Execute + 5 次重试 + `on_execute_failure_proceed_to(RecordSubmissionFailed)`；轮询采用 WaitFor Timer 形态，每次 Execute 一次查询并与已提交的 `check-status` 比较；3 天看门狗 `CheckOverdueWatchdog` 与轮询并行启动，共享 `check-status` 锁，结果已提交时 `dead_end`；14 天用 Flow timeout + `handle_timeout`，还配了 handler 失败兜底 `RecordExpiryFallback`。
- 最严重的问题：完全没有使用 Stream。实时状态改用 `change-count` 水位 Attribute + `wait_for_attribute_match`（`controller.py:78-101`）。skills `core/patterns.md` 明确说 revision 是水位而非事件流，可能跳过中间值，不满足“看到每一次状态变化”的保证；连带 item 9 的 `readStream` + resume token 缺失。
- 第二个问题：`CheckSecurity.execute` 是同步 Python，`portal_check_status(case_number)`（`services.py:11`）这个 fake 没有保留真实客户端应有的 timeout 参数；同步阻塞调用无法感知取消，Execute 超时后仍占用 Worker 槽位（item 2）。
- rubric 未覆盖的优点：通知都带稳定幂等 key；RPC 校验状态并防重复选槽；README 写明了假设。
- rubric 未覆盖的小问题：查询异常被 `except Exception` 吞掉当作“无变化”（有看门狗兜底，可接受）；RPC 读 `application-status` 不加锁，竞态无害；`change-count` 触发 FDG `unused_resource` 警告。
- 若遵循 skills `core/patterns.md` 的 “Responsive update / Stream” 小节（Flow 写 Stream、调用方用 resume token 读取，Attribute 用于恢复）和 polling 小节的 “Write Stream frames only on status changes. Consumers recover from Attributes”，即可避免 item 6、9 失败。
- 若遵循 skills 关于阻塞外部调用需自带客户端超时的指导（同步 Python 无法被取消），fake 保留 timeout 参数即可通过 item 2。

8/11
