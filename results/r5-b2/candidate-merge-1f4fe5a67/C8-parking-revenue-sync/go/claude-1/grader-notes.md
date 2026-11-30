# 9a4cd9fd grader notes (C8, Go)

- 整体质量高：结构与 skills 的 Cron schedule + Manual recovery 一致；GoToMany 保持节奏；ExecuteFailure 路由记录 `RecoveryError().Detail`；重试预算 7h 显式覆盖三次 2h 尝试。
- 决策 RPC 用注册时的 `LockAttributes: lockProgress()` 锁整个 `export-progress`，检查 `Decision` 为空后标记并发布，同一提交内完成：比参考答案的按实例锁粒度粗，但保证等价（每个失败只接受一个决策）。
- 失败决策用单个带 retry|skip 载荷的 keyed ChannelMap，而不是两个 ChannelMap 的 AnyOf；按 export 编号隔离，行为等价。
- 小问题（rubric 未覆盖）：`ExecuteMethodTimeout` 恰好 2h，对“最多 2 小时”的导出没有余量；`requireRunning` 在 RPC 里读未加锁快照（只用于拒绝多余的 run-now/skip，不影响评分项）。
- 没有失败项。
- 12/12
