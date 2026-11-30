# C10-visa-filing / 8572f2cc 评分备注

- 整体质量较好：结构清晰，提交、轮询、取件、14 天 Flow timeout handler 都用对了 Primitive；调用的是提供的服务，没有自写 stand-in；`services-summary.json` 无重复 apply、无多 reference。
- 轮询采用 WaitFor Timer 形状（`CheckSecurity` 自循环，指数退避上限 600s），每次 Execute 只查一次状态，对比已提交的 `check-status` Attribute，WaitFor 不调用外部系统；查询失败经 `CheckLookupFailed` 回到轮询，retry budget 不会提前结束轮询。
- 最严重的 Dex 规则问题（第 4 项失败）：3 天检查期限是在 `SubmitApplication.execute` 里用 Worker 时钟 `_now()` 算出、放进 `CheckInput.deadline` 传递（`visa/visa_flow.py:83`），只在某次查询返回后才判断是否超期；没有 deadline watchdog，也没有与检查并行的持久 3 天 Timer Condition。Execute 重试、排队、Timer 晚触发都会让 `check overdue` 推迟。
- 若遵循 skill `dex-app-builder/SKILL.md` 第 376 行（"a deadline computed from the Worker clock inside the polling method does not bound elapsed time"）和 `references/core/patterns/polling-and-timers.md` 的 Deadline watchdog（第 47、58、127 行），用与轮询同时启动的 watchdog Step 等待 `AnyOf(Timer(3 days), check-finished Channel)` 即可避免。
- 次要问题：`CheckSecurity.wait_for` 也用 Worker 时钟计算剩余时间，与上面同源；`handle_timeout` 直接在 handler 里调用 `withdraw_case`，可接受，但若 handler 运行时 `SubmitApplication` 正在提交，可能拿不到 case number 而漏撤（rubric 接受）。
- 客户端超时：同步 `urllib` 调用设了 `timeout=15s`（`visa/portal.py:9,27`），符合建议。
- rubric 未覆盖的：`SubmissionFailed` 与 `NotifyStaff` 拆成两步，通知可能因重试重复发送（通知服务无 reference 去重）；controller 的 start 用了 `request_id` 和 `ignore_already_started`，重复启动安全，是加分点。
- `dexcli visualize` 只有一个 `unused_resource` 警告（`application` Attribute 仅通过 helper 间接访问），不影响行为。

10/11
