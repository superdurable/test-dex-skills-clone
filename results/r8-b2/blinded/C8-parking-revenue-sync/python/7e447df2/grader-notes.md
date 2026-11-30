# C8 / 7e447df2 评分笔记

- 总体质量高：一个长跑 Flow，`WaitForExport` 用锚定 `next_due` 的 durable Timer，`go_to_many(WaitForExport, BookExport)` 保证慢导出不拖节奏；reference 为 `flow_id/export/n`，与重试轮次无关；`RetryPolicy(3, total_duration=7h)` 加 `ExecuteFailure` 路由记录 `recovery_error.detail`；graceful_complete 只在 booked+skipped==total 时触发，未决失败使 Flow 保持打开。
- 与参考答案机制不同但等价：run-now/skip 合成一个 RPC `change_next_export(number, skip)`，在加锁的 `SUMMARY.action` 里认领槽位并发布单一 `WAKE_SCHEDULE` Channel；失败恢复没有 operator-wait Step，而是 `resolve_failed_export` 在 `SUMMARY_LOCK` 下读 controller 精确加载的 `failed-exports/<n>`，校验 round、删除条目，并通过 `RPCResult.next_steps` 原子地启动 `BookExport` 或 `RecordFailureSkip`。二者都满足"每个失败只接受一次决定、无残留消息"。
- 最严重的 Dex 规则问题（轻微）：`agreement-summary` 与 `failed-exports` 未声明 `writes_require_lock`，靠"所有写者都持 `SUMMARY_LOCK`"的约定保证串行，`dexcli visualize` 报两条 `lock_requirement_not_declared` 警告；`failed-exports` 的保护锁是另一个 Attribute 的锁，后续改动容易漏。
- rubric 未覆盖的不足：演示用的 `reject_first_round` 写进生产启动输入和 `demo-rejections` Attribute，测试钩子混入生产 Flow；计划跳过和失败跳过的窗口收入不并入下一次导出（README 明说），treasury 维护期间的钱永远不入账，业务上值得商榷；`execute_method_timeout=2h` 恰等于最长导出时间，无余量。
- rubric 未覆盖的优点：round 号防止过期或重复的恢复操作误伤下一轮失败；run-now/skip 带期望槽位号，Timer 与操作竞争时有明确的胜出规则；Timer 锚定 cutoff，Worker 延迟不累积漂移。
- 若遵循 skill 中 Attribute 并发写需声明 `writes_require_lock` 的指引，可消除 visualize 警告；遵循"测试覆盖配置而非改生产输入"的指引可去掉演示钩子。
- rubric_passed/rubric_total: 12/12
