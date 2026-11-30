# C10-visa-filing / d7967ae5 评分说明

- 总体质量高：组合了 Execute failure recovery（`RecordSubmissionFailed`）、WaitFor Timer 轮询（`PollCheck`）、单分支 Join watchdog（`AwaitCheck` 竞速 3 天 Timer）和 graceful timeout（`handle_timeout`）；WaitFor 只声明 Timer/Join/Channel，portal 调用都在 Execute，schema 完整。
- 最严重问题（第 4 项失败）：`PollCheck` 在分支里自己提交终态 `CHECK_STATUS`（approved/refused，flow.py:124-125），而 `AwaitCheck` 的 Timer 路径（flow.py:151-157）不持有共享锁、也不检查已提交的状态。Timer 胜出时在途的 `PollCheck` 可能已提交 refused/approved，`AwaitCheck` 仍记录 `check overdue` 并通知 staff，出现 `check-status=refused` 与 `outcome=check overdue` 并存。
- 对应 skill 指引：按 `core/patterns.md` 的 deadline watchdog 骨架，分支只用 `end_branch` 报告、由 join Step 提交终态；或像参考答案那样把状态提交放进一个与 watchdog 共享 `execute_lock_attributes` 锁的短 Step，watchdog 只在检查仍未结束时记录 overdue。skill 的"晚到结果无害"只在分支不写终态时成立。
- 状态显示：每次状态变化都提交到 `check-status`，controller 先 `get_attributes` 再 `wait_for_attribute_match(not_equal_to)`，符合要求。
- 14 天超时：`handle_timeout` 没有 case number 时仍按 reference（申请号）撤回，而非 rubric 写的"跳过"；submit 按 reference 去重，提交可能已被接受但未记录 case number，按 reference 撤回更稳，判为正确替代。fake `withdraw` 未注明幂等。
- rubric 未覆盖：交付物没有 `pyproject.toml`/`requirements.txt`，没有固定已发布 SDK 版本（job.json notes 已记录）。
- rubric 未覆盖（好的）：lookup 重试用尽经 `ResumePolling` 回到轮询，由 watchdog 兜底；portal 调用均为 async，可被 async cancellation 中断，无需 client timeout；`choose_pickup_slot` 在未批准或已有 outcome 时拒绝。
- `dexcli visualize` 仅 1 个 warning（`start_input_unresolved`，`Application` 定义在 `services.py`），不影响正确性。

rubric_passed/rubric_total: 10/11
