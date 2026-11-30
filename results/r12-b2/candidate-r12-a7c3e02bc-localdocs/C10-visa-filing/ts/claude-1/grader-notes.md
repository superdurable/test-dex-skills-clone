# C10 visa filing / c77b7b91 评分笔记

- 总体质量高：TS 解答几乎逐条照搬 skill 的 Deadline watchdog 模式（`core/patterns.md`）：`SubmitApplication` 用 `checkResult.fork` 同时启动 `PollSecurityCheck`（WaitFor Timer 轮询，每轮一次 lookup）和 join Step `AwaitSecurityCheck`（`AnyOf(forFirstBranch, Timer(3d))`），join Step 是唯一决策者，无需锁。
- 提交：应用号作为 portal reference、5 次重试、`ExecuteFailure` 路由到可重复的 `RecordSubmissionFailed`；14 天 Flow timeout + HANDLER，handler 撤案、通知旅客、记 `expired`，另有 handler 失败路由。
- 实时状态：所有中间状态写入 `status` Attribute，controller 用 `waitForAttributeMatch(notEqualTo)` + `getAttributes`，符合 item 6。
- 最严重的 Dex 规则问题：无明显违规。小瑕疵：`lookupCheckStatus`/`withdrawCase` 接口没有接收 `AbortSignal`，skill 伪代码要求把 cancellation signal 传给支持它的调用（参考答案同样接受此简化，Execute method timeout 仍是上界）。
- 小瑕疵：`status` 被 Step 无锁写入而 RPC 持锁读改写；当前流程中 approved 之后只有 timeout handler 可能并发写，风险很低，rubric 未覆盖。
- 小瑕疵：`AnyOf` 同时就绪时 `hasTimerFired` 优先判 overdue，与 skill 一致（结果未提交，可接受）。
- visualize 两个 warning：`start_input_unresolved`（`VisaApplication` 定义在 `services.ts`）和 `unreachable_step`（`RecordExpiryCleanupFailed` 仅由 timeout handler 失败路由到达），均不影响正确性。
- rubric 遗漏：未考察 timeout handler 失败路由（本解答加分项）；未考察提交结果未知时按 reference 撤案（本解答无 case number 时也按 reference 撤案，比参考答案更稳妥）。
- 状态名用下划线（`submission_failed`、`check_overdue`）而非提示原文的空格形式，属展示差异，不扣分。

rubric_passed/rubric_total: 11/11
