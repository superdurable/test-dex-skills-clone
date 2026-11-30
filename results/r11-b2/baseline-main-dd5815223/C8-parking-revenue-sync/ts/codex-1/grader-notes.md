# dae7923f / C8-parking-revenue-sync 评分说明

- 总体质量高：一个 `ParkingTreasurySync` Flow 管一个 agreement；`AwaitNextExport` 用锚定到 `flowStartedAt` 的 durable Timer（`Timer.byDuration(dueAtMs - now)`），Timer 或 run-now 时 `goToMany(AwaitNextExport, CollectTakings)`，导出耗时不影响节奏；`compile` 与 `visualize` 均通过。
- run-now / skip-next 合并为一个 `overrideNext` RPC + 一个 `schedule-changed` Channel，动作写在加锁的 `schedule` Attribute 里；`AwaitNextExport.execute` 持同一把锁，Timer 胜出时清掉残留消息，不会误唤醒下一次等待。与 rubric 的两个 Channel 写法不同，但保证相同，按等价机制判过。
- 失败恢复：`BookExport` 重试 3 次，`totalDurationMs` 为 6h+60s，`executeMethodTimeoutMs`/`heartbeatTimeoutMs` 为 2h，第三次尝试可达；`ExecuteFailure` 路由到 `RecordFailedExport`，把 `recoveryError.detail` 写进 `failed-exports`。`decideFailure` 用精确实例 lock+load，加 `cycle` 校验，检查、删除、publish 在同一次提交里完成，同一次失败只接受一个决定。
- 完成条件：`RecordResolution` 在 progress 锁下计数，booked+skipped 达到 exportCount 时才 `gracefulComplete`，待决定的失败导出会让 agreement 保持打开。
- 未发现 Dex 规则违规。`waitFor` 里读时钟只用来计算 schedule，skill 明确允许（"Reading the time ... to compute a schedule is fine"）。
- rubric 没覆盖的问题：`CollectTakings` 用默认重试（4 小时内无限次）、默认 1 分钟 heartbeat，也没有 `ExecuteFailure`；如果真实的汇总调用一直失败或长时间不回报，会让整个 agreement 失败，而不是交给运维处理。测试开关 `rejectFirstCycleFor` 放在生产 Flow 输入里，属于轻微的结构问题。
- rubric 没覆盖的优点：每次导出固定一个取数窗口并冻结金额，重试金额一致；RPC 带 exportNumber/cycle，过期请求返回 stale。
- 没有失败项，不需要指出哪条 skill 指导能避免失败；若参照 skill 的 Manual recovery 给 `CollectTakings` 也配上重试上限和 `ExecuteFailure`，上面那个缺口就能补上。

12/12
