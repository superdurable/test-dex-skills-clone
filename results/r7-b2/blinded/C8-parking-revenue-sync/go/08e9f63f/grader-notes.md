# C8 grader notes: 08e9f63f

- 总体：设计紧凑且正确。一个 Flow 对应一个 agreement；锚定式 6 小时 Timer 与 `GoToMany(bookExport, awaitExport(n+1))` 保证节奏不漂移；booking reference 用 Flow ID + 导出编号；retry 策略为 3 次、7h total duration、2h1m 超时，可以跑满第三次；完成判断用显式计数加 `GracefulComplete`。编译和 visualize 都通过。
- 运行 retry/skip 的方式与参考不同：没有 operator-wait Step 和 ChannelMap，`recordFailure` 返回 `DeadEnd`，由加锁的 `ResolveExport` RPC 在同一次 commit 里检查 `failed` 状态并认领，再用 `NextSteps` 移到 `bookExport` 或 `finishAgreement`。这符合 SDK 对 `DeadEnd` 的说明（"Use it only when an RPC ... will resume the Flow later"），每个失败导出最多接受一个决定，也不会留下多余消息，按替代方案判为通过。
- 最严重的 Dex 规则问题：全部导出历史（`State.Exports`，最多 10000 条）放在一个 Attribute `agreement` 里，每个 Step 和 RPC 都整体读写一次。这违反 skill 的 "Bound growing collections ... never in one Attribute rewritten on each change"（SKILL.md:274）。同时一把全局锁串行化所有写入方，`ResolveExport` 碰到锁冲突时立即报 `RPCLockConflictError`，controller 直接返回 400，没有重试。
- 其他小问题：visualize 报 `lock_requirement_not_declared`（没有声明 `WritesRequireLock`）和 `v2_step_group_shape`（group "agreement" 分成两段）；10000 的上限是自己加的业务限制；数据类型名 `State`、`Command`、`Decision` 偏泛，不是领域名；run-now 与 skip 共用一个带 `Skip` 标志的 Channel，可以接受。
- rubric 漏掉的点：没有检查 Attribute 是否无界增长、是否整体重写，也没有检查 RPC 锁冲突的处理；Dex Web 里看不到"等待运营决定"的运行中 Step，这一点 rubric 也没有要求。
- 可避免问题的 skill 指引：按 SKILL.md "Bound growing collections" 和 patterns.md 的 AttributeMap 用法，把失败导出放进以编号为 key 的 AttributeMap，完成计数单独存，RPC 只锁精确实例（参考答案就是这样做）；按 patterns.md 的 `RPCLockConflictError` 指引，controller 做有界重试。
- 12/12
