# c8629fa8 / C10-visa-filing 评分说明

- 总体质量较高：Python 实现结构清晰，提交走 Execute + 稳定 reference（application number）+ 5 次重试 + `ExecuteFailure` 恢复 Step；轮询用 WaitFor Timer 形态（`PollCheck` 等 30 分钟 Timer，Execute 中一次查询，`ApplyCheckResult` 提交变化后回到轮询）；3 天 watchdog `CheckDeadline` 与提交结果的 Step 共享 `check-closed` lock；14 天用 Flow timeout + `handle_timeout`。compile 与 visualize 均通过，verify.py 覆盖了主要路径。
- 最严重的问题（item 6）：完全没有 Dex Stream。实时状态改用 `wait_for_attribute_match(not_equal_to(last_seen))` 长轮询。skills `core/patterns.md` 明确说 revision/Attribute 等待是 watermark 不是事件流，"A wait may skip intermediate values"；要展示每一次变化应写 Stream，并用 resume token 读取。当前设计在两次长轮询之间若发生多次变化会丢中间状态，且 Flow 关闭后无法再等待。
- 次要问题（未计分）：`ExpiryRecovery` 只作为 timeout handler 的 `on_failure_proceed_to` 目标，visualize 报 `unreachable_step` warning，属工具误报性质，设计本身可接受。
- 次要问题（未计分）：同步 Python 的 `lookup_status` / `submit` 调用没有 client timeout（Execute 无法取消阻塞 I/O），按 rubric 仅建议。
- rubric 未覆盖的优点：start 使用基于输入哈希的 `request_id` + `ignore_already_started`；通知都带稳定的去重 key；RPC 只接受一次且只在 `awaiting pickup slot` 后接受。
- rubric 未覆盖的瑕疵：`SubmitApplication` 在调用 portal 前写 Attribute，若最终失败依赖 Dex 丢弃失败 attempt 的写入，问题不大；`CheckDeadline` 在 lock 下调用 `notify_staff`，只与 Step 共享，按 item 10 允许。
- 若遵循 skills 中 "Responsive update / Stream" 一节（Flow 在状态变化时写 Stream，调用方用 resume token 向前读；Attribute 用于新打开的页面恢复）以及 patterns.md:453 "Write Stream frames only on status changes"，即可避免 item 6 的失败。

rubric_passed/rubric_total: 10/11
