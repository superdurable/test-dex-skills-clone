# b43363e1 grader notes (C8, TypeScript)

- 设计与 f9db4522 同类：锚定式 Cron，单个状态 Attribute 加共享锁；失败后 DeadEnd，决策 RPC 在锁下检查 `status==='failed'`，用 `nextSteps` 重新启动 `BookExport`，或标记 skipped 并通过 `CloseAgreement` 完成。原子认领成立，step.md:90 支持“没有活动 Step 时由 RPC 推进”。
- 重试预算 6h01m 只比三次 2h 尝试加退避多约 1 分钟，余量很小但显式且够用。
- 小问题（rubric 未覆盖）：`OpenAgreement` 对非法 count 抛异常而不是 `forceFail`，按默认策略会被当成可重试错误（error-handling.md:15 “Local defect ... Never convert it to a retryable”），controller 已先校验；假账本永远成功，无法演示失败路径；代码压成很长的单行，可读性差；TS 类型名 `State`、`Job`、`Schedule` 偏通用；在 Flow 里加了 1000 次的上限。
- 没有失败项。
- 12/12
