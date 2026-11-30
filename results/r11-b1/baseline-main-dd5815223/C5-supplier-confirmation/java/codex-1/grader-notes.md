# 12e45b9d / C5-supplier-confirmation 评分说明

- 总体质量高：单个 `AwaitDecision` 用 `Wait.anyOf(decisionReady.forOne(), Timer)` 等待；三个 RPC 共享 `first-candidate` 锁（与 Execute lock 相同），同一 commit 里记录候选回复并发布唤醒 Channel；Execute 先查 `hasTimerFired()`；确认分支才调用 fulfilment；所有分支 `gracefulComplete`，`order-state` Attribute 可读。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（item 1 失败）：`Candidate.winsOver` 让同一毫秒到达的 confirmation 覆盖已记录、已发布唤醒、调用方已收到成功的 decline 候选。Execute 只按 `first-candidate` 路由，所以这是 RPC 改写已记录的 admitted reply；而且"同一时刻"按 Worker 本地 `clock.millis()` 相等判定，跨 Worker 时钟偏差下没有意义。窗口没有在第一个回复时关闭，既不是干净的 definition (a)，也不是 skill 的仲裁 round 模式。decline 不能覆盖 confirmation，所以 item 4 仍通过。
- 时钟使用（记录，不扣分）：`waitFor` 用 `FlowStartedAt + 48h - clock.millis()` 算 Timer 时长，锚定 Dex 提供的 Flow 开始时间，结果等价；RPC 拿时钟和存储的 deadline 比较来拒绝迟到回复，skill 明确允许。
- rubric 没覆盖的问题：`order-state` 初值只靠 controller 的 `StartFlowOptions.addAttribute` 写入，别的启动方式会在 `admit()` 里 NPE；controller 只等决策 Step，fulfilment 结果要后续 `get`（README 已说明）；controller 对 `RpcLockConflictException` 做了有界重试，这点好。
- 可避免失败的 skill 指引：dex-app-builder SKILL.md 的 "Ranked events keep their business priority rule"：定义 (a) 下第一个提交的回复胜出，之后的回复一律拒绝；如需按业务优先级仲裁，用锁定 round + 关闭窗口，按 rank 加 admission order 选，而不是用时钟 tie-break 在 RPC 里改写候选。
- 12/13
