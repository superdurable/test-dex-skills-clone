# a03a2944 / C10-visa-filing 评分笔记

- 整体质量：较好。结构清晰，用 WaitFor Timer 轮询（`CheckSecurity`），提交用固定 reference 加 5 次重试和 `on_execute_failure_proceed_to`，14 天用 Flow timeout + `handle_timeout`，controller 用 `wait_for_attribute_match` 等 `status-version` 变化。compile 和 visualize 都通过（visualize 有一个 `unused_resource` 警告，属于误报：`STATUS_VERSION` 通过 `_set` 间接访问）。
- 最严重的 Dex 规则问题：3 天 check overdue 的上限不是持久的 Timer，而是 `CheckInput.remaining_s` 每轮扣掉一个 Timer 间隔（`visa/flow.py:44,108,119-123`）。它是在轮询循环里算出来的轮次预算：Execute 耗时和默认重试的 backoff 都不计入，门户出故障时实际经过时间会超过 3 天。README 也承认 overdue 路径没有测试。按 skill `references/core/step.md` 和 `SKILL.md` 的 "Deadline watchdog" 指引（并行启动一个 Step 等 `AnyOf(Timer(3 days), check-finished Channel)`，在锁下判断检查是否还没结束），这一项可以避免。
- 次要问题：`CheckSecurity` 没有设置 retry 或 method timeout，用的是默认值；同步 `urllib` 不能响应取消，但有 15s 客户端超时（`portal.py:8`），符合推荐。
- 次要问题：`controller.watch_state` 用 `except Exception: pass` 吞掉所有错误（`controller.py:59-61`）；run 关闭后调用方的循环会立即返回、变成忙轮询，也会掩盖真实错误。rubric 没有覆盖这一点。
- 亮点：`WithdrawCase` 在提交进行中超时、还没有 case number 时，会用同一个 reference 再提交一次来找回 case 再撤回（`flow.py:150-159`），考虑到了取消时提交已落地的情况，比参考答案更周全。不过如果提交原本没落地，这一步会新建一个 case 再撤回，属于可以接受的副作用。
- 亮点：RPC 用 `PICKUP_SLOT` 锁加 `is_transactional`，只在 approved 后接受一次选择。
- rubric 未覆盖：通知服务没有去重 key，恢复 Step 重复执行会重复发通知（服务本身不支持 key，可以接受）；`status-version` 计数器作为变化信号是对 Attribute match 的合理变体。
- 服务日志：没有同一业务 key 被应用多次，也没有一个 key 用了多个 reference；5 次 refused 走到 submission failed 路径有实际证据。

10/11
