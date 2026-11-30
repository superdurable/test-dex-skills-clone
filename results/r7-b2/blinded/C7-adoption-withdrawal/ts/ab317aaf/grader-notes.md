# ab317aaf / C7-adoption-withdrawal 评分笔记

- 总体：质量高，业务规则全部覆盖。`HomeVisitFlow` 作为独立顶层 Flow，由 `StartHomeVisit` 通过 Client 以稳定 ID `visit-<applicationNumber>` 启动，结果经 `recordHomeVisitReport` RPC 写回 `visit-reports` Channel，属于 rubric 认可的替代设计；compile 与 visualize 均通过（只有 2 个 `start_input_unresolved` warning）。
- 撤回竞争：withdraw RPC 在 `application-record` 锁下同时写 status 并 publish `withdrawals`；各 Execute 先检查 `withdrawn`，所以即使 reconcile Timer 按 canonical order 先被选中，撤回也稳赢。这比单靠 Channel 声明顺序更稳。
- 停止 visit：`StopHomeVisit` 的 Execute 调 `stopFlow`，正确把 not found/not active/closing 当作已结束，只有真正停掉时才记 `stoppedVisitNumber`。
- 最严重的 Dex 规则问题（轻微）：`StartHomeVisit` 在持有 `application-record` Execute 锁的同时调用外部 `client.startFlow`，重试最长 10 分钟；skill “Locks cover short commits only” 不建议在有外部调用的 Step 上加锁，期间 withdraw/decision RPC 会遇到锁冲突（controller 用 `withLockRetry` 兜底）。作者有意用它保证“已撤回就不启动 visit”，属于有理由的取舍。
- 其他观察：设计偏复杂（visit 每 6 小时轮询、application 每日 reconcile Timer、21 天 Flow timeout + 21 天 deadline Timer 双重保护）；`WaitForNextVisitCheck.waitFor` 用 `Date.now()` 计算剩余时长，按 skill “读取时间来算调度是可以的”不算违规。
- 撤回后 status 立刻显示 `withdrawn`，`stoppedVisitNumber` 稍后才出现；若 `StopHomeVisit` 重试耗尽，status 已是 withdrawn 但 visit 可能仍在运行，rubric 未覆盖该失败路径。
- rubric 遗漏：未考察“visit 被 visit team 直接停止、没有回报”时 application 是否会卡住；本解答用 reconcile Timer + `describeFlow` 处理了这一点（加分项）。也未考察锁持有时长。
- 若遵循 skill `dex-app-builder/SKILL.md` 的 “Locks cover short commits only”，可把 startFlow 移到无锁 Step、再用短的加锁 Step 提交，避免锁冲突。

rubric: 14/14
