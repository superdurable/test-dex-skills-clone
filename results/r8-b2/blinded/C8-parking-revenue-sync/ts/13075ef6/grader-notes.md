# 13075ef6 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 `ParkingTreasuryAgreement` Flow 管一个协议，锚定式排期（`dueAtMs = cutoff + 6h`）配合 `goToMany(PrepareExport, AwaitExportSlot)`，导出耗时不会推迟后续节奏；compile 和 visualize 都通过。
- 精确一次：reference `${flowId}:export:${n}` 在排期 Step 里定下来，所有尝试和人工重试 round 都复用它；金额只在 `PrepareExport` 里算一次，存进 Step 输入。
- 人工恢复：`maximumAttempts: 3`，`totalDurationMs` 显式设为 6h+60s（默认 4h，不够三次慢尝试），`ExecuteFailure` 把 `recoveryError.detail` 写进 `rejected-exports/<n>`。
- 和参考答案在机制上有几处不同，按等价设计判通过：(1) run-now/skip-next 合成一个加锁 RPC，动作记在 `schedule` Attribute 里，再发到按 export 号分键的 ChannelMap，和做决定的 Execute 共用 `schedule` 锁；(2) 恢复决定用一个按 `export:round` 分键的 Channel，消息里带 retry|skip，相当于 AnyOf；(3) 决定 RPC 在共享的 `progress` 锁下，读取调用时 load 进来的 map instance，删除条目和 publish 在同一个 commit 里完成，再加上 round 分键，遗留消息不会决定下一次失败。
- 没有发现严重的 Dex 规则违规。小问题：`PrepareExport` 用的是默认 heartbeat 超时（60s），真实汇总如果长时间不发 heartbeat 会被判超时（参考答案专门调大了；对应 skill core/step.md 的 "Heartbeats and checkpoints"）。
- 设计瑕疵：测试用的故障注入字段 `rejectFirstRoundFor` 是生产启动输入的必填项，还跟着 `Booking` 一路传给 ledger 调用，把 mock 控制混进了业务契约。
- rubric 没覆盖到的：好的方面，跳过一个未来的时段时，它的 takings 会结转到下一个窗口，窗口是半开区间，README 也写清楚了；不足的方面，operator 必须先读 state 才知道下一个 export 号和 round，接口稍重，好处是能防止过期请求误用别的时段。
- rubric 3、7 写死了 "两个 Channel / AnyOf"，这里用的是带动作载荷的单个 Channel，加上 Attribute 锁，保证相同；建议 rubric 明确写出这种等价设计可以接受。
- 12/12
