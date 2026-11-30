# 2ab0fc17 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 `ParkingAgreement` Flow，锚定式 6 小时排程（`next.DueAt + 6h`）配合 `GoToMany(ReadTakings, WaitForExport)`，慢 export 不会让节奏漂移；所有写 `agreement` 的 Step 都带 Execute lock，RPC 也锁同一个 Attribute。
- 设计和 skill 的 cron/manual recovery 模式不同：没有 Channel、ChannelMap 和 operator-wait Step。run-now/skip 由 RPC `OverrideNext` 在同一个 commit 里 claim slot、用 `NextSteps` 启动 Step、`CancelSteps(WaitForExport)`；人工决定由 `ResolveFailed` 在锁内检查并删除 failure 记录后直接启动重试。按评分规则 2，它满足同样的持久性、不丢不重、无竞争保证，所以判为通过。
- stale-slot 守卫（`agreement.go:159`）兜住 Timer 和 RPC 的竞争；带 round 的决定避免旧决定作用于下一次失败；重试沿用已读到的金额，reference 只按 export number 生成，保证 exactly-once（services-log 里 applied_more_than_once 为空，有 1 次 duplicate 被 ledger 去重）。
- 最明显的 Dex 规则缺口：`dexcli visualize` 报 `lock_requirement_not_declared`，`agreement` 有多个 Step 和 RPC 写入，但定义没有声明 `dex.WritesRequireLock()`。目前所有写入方都拿同一个锁，功能上正确，但以后新增一个不带锁的写入方时不会被发现。skill 中 Locks 一节关于 Attribute 写入要求的指引能避免这一点。不影响得分。
- 时间预算：`BookExport` 的 method/heartbeat timeout 都是 2h1m，只比 2 小时长 1 分钟，余量很小但符合 rubric；TotalDuration 7h 足够三次慢尝试。Go 把 `ctx` 传给了 HTTP 调用，不需要客户端超时。
- rubric 没覆盖的问题：operator 调用时必须给出 round（README 里有说明），比参考设计多一步；全部状态都放在一个 JSON Attribute 里，所有写入都在同一个锁上串行，360 次 export 规模下没有问题。`ReadTakings` 失败也会进入同一个人工恢复路径，这个处理是合理的。
- rubric 没覆盖的优点：controller 支持 request ID 重放、处理 RPC lock conflict 时会重试，start 用 `IDReuseDisallow` 加 `AlreadyStarted` 忽略。
- 如果按 skill 的 Manual recovery 和 Cron schedule 模式（Channel + AnyOf），会更贴近 Dex Web 的展示（operator wait 可见），但当前设计没有正确性失分。

12/12
