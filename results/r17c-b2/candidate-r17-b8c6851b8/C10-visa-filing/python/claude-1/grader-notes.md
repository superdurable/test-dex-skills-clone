# 3a4357f4 / C10-visa-filing 评分说明

- 总体质量：结构简洁，Flow 和 controller 完整，正确调用提供的 portal 与 notification 服务；submit 用稳定 reference `visa-submit-<application_number>`，5 次重试后经 `on_execute_failure_proceed_to` 进入 `SubmissionFailed`；14 天用 Flow timeout + `HANDLER` 策略；live status 用 Attribute + `wait_for_attribute_match`。请求日志无重复生效的 business key。
- 最严重的 Dex 规则问题：3 天检查期限是 `SubmitApplication` 用 Worker 时钟算出的 `deadline_epoch`，放进 `Polling` input，只在每次 lookup 的 Execute 里检查（`visa_app/flow.py:88`、`:119`）。lookup 失败重试、backoff 或排队时不会触发 `check overdue`，属于 rubric 第 4 条点名的失败形态。
- 次要问题：`check_status` 的 HTTP 错误走默认重试策略，没有 failure 路由；默认 retry 预算耗尽时 Flow 直接失败，没有业务状态（rubric 未计分）。`CheckSecurity.wait_for` 里用 `datetime.now()` 算 Timer 时长，不影响正确性，但它依赖了 input 里的 Worker 时钟 deadline。
- 每个 status call 都有 `httpx` 15 秒超时和 async 取消，满足第 2 条。
- `SubmissionFailed`、`CheckOverdue` 重复执行时可能重复通知 staff（服务没有去重 reference），rubric 接受。
- rubric 没覆盖的问题：`dexcli visualize` 失败，5 个 Step 都缺 `# dex:group` / `# dex:explanation` 指令（FDG 2.0）。`SubmitApplication` 先把 `check-status` 写成 `received`，之后才做第一次 lookup，这是合理的初始值。
- 按 skill 指导可避免的失败：`references/core/patterns/polling-and-timers.md` 的 deadline watchdog 一节明确写了「a deadline that the polling method computes from the Worker clock does not replace it」，Step input 也不能带 deadline（`core/step.md:155`）。照做应改成与轮询 Step 并行的 `AnyOf(Timer(3 days), check-finished Channel)` watchdog，再加共享锁。FDG 指令见 `references/python/python.md:214-215`。

rubric_passed/rubric_total: 10/11
