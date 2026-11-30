# 225012e7 / C4-budget-revision 评分笔记

- 总体质量高：`budget/flow.go` 结构清楚，compile 和 `dexcli visualize` 都通过；三个阶段分成三个 Step，各自 `MaximumAttempts: 2` 并有 `ExecuteFailure` 路由；obsolete（409）记为 withdrawn 并跳过 save；check 失败走 `checkFailed`，保证每个部门恰好一个事件；报告既是完成输出，也是 `round-report` Attribute。
- 互斥机制和 reference 不同：没有 token Channel，而是只有一条 applier 链（`awaitNextAdjustment` 消费 `DepartmentEvents.ForOne`，按到达顺序串行跑 open -> compute -> save -> finish，再循环回来）。只有这条链写 `Outcomes`，所以没有 race；事件持久保存在 Channel 里；覆盖整个 open 到 save 的跨度。按评分规则 2 判为等价的正确设计。
- 时间预算正确：check Step 的 method/heartbeat timeout 是 4h30m，compute 是 10m，`TotalDuration` 24h 有界，`ctx` 传进了 `http.NewRequestWithContext`。
- 最严重的 Dex 规则问题：无硬性违规。较弱的点：循环 Step `awaitNextAdjustment` 和 `finishAdjustment` 没有 `ExecuteFailure` 路由；它们只做 Dex 状态读写，但一旦耗尽重试，整个 round 会卡住（reference 的 handoff 有 failure route）。
- rubric 没覆盖的风险：Worker 的 `MaxConcurrentTasks: 64` 加上 4 小时的 check，部门数超过 64 时 check 不能"同时"跑，而且 applier 链的 Step 会排在长时间的 check 后面，违背"检查通过后立即应用"；controller 允许最多 400 个部门，这一点没考虑到。
- rubric 没覆盖的风险：`update()` 按部门名匹配，Flow 本身不拒绝重名部门（只有 controller 校验）；直接用重名输入启动会导致一次 apply 把两条记录都标为完成。
- services log 里 Marketing/HR 的 save 各 applied 两次，这发生在前两轮（旧代码把 `sheet_version` 当数字解码，失败后重试）；最终代码改成 `any`，第三轮只 save 一次。按代码评分，log 只作佐证。README 承认 save 没有幂等键，丢失回复时可能重复应用，这是服务本身的限制。
- 如果遵循 skill 的 Critical section 模式（handoff 也配 `ExecuteFailure` -> Release）和 Multiple instances 关于限定 fan-out 的提示，上面两点弱项就能避免。

15/15
