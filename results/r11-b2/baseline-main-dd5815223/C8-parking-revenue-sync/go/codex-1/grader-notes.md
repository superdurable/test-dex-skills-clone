# C8 评分说明（run 9880fb92）

- 总体质量高：一个长期运行的 `ParkingAgreementFlow`，锚定式 6 小时 Timer + `GoToMany` 防漂移，引用 `parking/<FlowID>/<n>` 稳定，失败记录在 `failed-exports` AttributeMap，`GracefulComplete` 只在 booked+skipped==count 时触发。编译和 `dexcli visualize` 都通过。
- 与参考设计不同但成立的两处：(1) run-now/skip 用一个 RPC + 锁下的 override Attribute + 单个 `wake-scheduler` Channel，Execute 在锁定快照里处理 Timer 与 override 同时发生的竞态并删除多余唤醒消息；(2) 人工恢复不用等待 Step，而是失败分支 `DeadEnd`（Flow 保持运行），由事务性 RPC `ResolveFailedExport` 在同一提交里校验 round、删除条目并返回 `NextSteps`，没有残留消息问题。两者保证等价，按规则判通过。
- 最严重的 Dex 规则问题：无硬性违规。`failed-exports` 的写入者都持有 `agreement-progress` 锁，实际安全，但没有用 `WritesRequireAttributeLock` 声明，visualize 报 `lock_requirement_not_declared` 警告。
- rubric 未覆盖的风险：`scheduleExport`、`recordExportResult`、`recordFailedExport` 的重试只有 3 次 / 30s 且无失败路由，Worker 短暂中断就可能让整个 90 天协议失败；`sumExportTakings` 用默认超时和心跳，若汇总本身是慢的部分会超时；`bookExport` 方法超时恰好 2h，没有留余量。
- rubric 未覆盖的优点：失败按 round 区分，过期的决策被拒绝；重试复用原金额和窗口；skip 时把收入顺延到下一窗口；controller 对 `RPCLockConflictError` 做了退避重试，并使用稳定 request ID。
- 可避免上述风险的 skill 指引：`core/step.md` 重试与锁快照部分、`core/rpc.md`「Lock conflicts ... retry with bounded backoff」以及 Developer reference 的写锁声明。

rubric_passed/rubric_total = 12/12
