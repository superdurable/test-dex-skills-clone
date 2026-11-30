# 9ac832f6 / C8-parking-revenue-sync 评分笔记

- 总体质量高：单个 `ParkingTreasurySync` Flow，`goToMany` 让导出和下一次等待并行，所以慢导出不会推迟节奏；同一个 reference 跨重试和人工重试都不变，`gracefulComplete` 只在所有导出都已入账或跳过后触发。compile 和 visualize 都通过。
- 人工恢复设计严谨：`failure-commands` 的 key 是 `number:round`，`resolveFailedExport` 在 `progress` 锁下检查待决条目并在同一个 commit 里删除。同一个失败只能接受一个决定，多余的消息也不会决定下一轮失败。
- 运营动作用一个 RPC 加 override 字段，再加按导出编号 key 的 ChannelMap，取代 rubric 要求的两个 Channel。保证相同，按替代方案判为通过；调用时要带上下一次导出的编号，过期请求会被拒绝。
- 最大的 skill 偏离（不扣分）：`WaitForExport.waitFor` 用 `slot.dueAtMs - Date.now()` 从存下的时间戳重新算剩余时间。SKILL.md "Deadlines that trigger work" 写的是 "Never re-derive the remaining time from a stored timestamp"。rubric 第 2 条明确接受按目标时间计算的锚定调度，所以不扣分。
- rubric 没覆盖的问题：`pendingFailures` 的互斥用的是整个 `progress` 锁（粗粒度），没有用 AttributeMap 实例锁。所以每个决定 RPC 都会和 schedule、resolution Step 抢锁，只能靠 controller 遇到 `RpcLockConflictError` 时重试来缓解。另外 `PrepareBooking`（读取收入）沿用默认 timeout 和 retry，读取失败也不会转给运营处理。
- rubric 没覆盖的优点：`requestId` 让 start 和 RPC 重试幂等；`executeMethodTimeoutMs` 和 `heartbeatTimeoutMs` 都设成 2h，和 SKILL.md "Silent calls need a higher heartbeat timeout" 一致；controller 在 Flow 结束后改用 `getAttributes` 兜底读状态。
- 如果要避免上面那条偏离：按 skill 的做法，每次等待都开一个完整的 `Timer(6h)`。代码更少，测试里也可以直接跳过 Timer。

rubric_passed/rubric_total: 12/12
