# 25a6ed4d / C7-adoption-withdrawal 评分笔记

- 整体：编译和 `dexcli visualize` 都通过。设计走的不是参考答案的 Channel + `AnyOf` 路线，而是一个由 RPC 驱动的状态机：`AdoptionApplication` 用 `deadEnd` 保持 Flow 打开，再由带 `application-state` 锁的 transactional RPC（`withdrawApplication`、`decideApplication`、`recordVisitResult`）返回 StepMovement 推进 Flow。`HomeVisit` 是独立的顶层 Flow，用稳定 ID `visit:<number>` 通过 Client 启动，结果用 RPC 写回。这套是合法的 Dex 设计，不丢消息，也不会重复生效。
- 最严重的问题（第 5 项）：同一时刻到达时撤回不能保证赢。谁先抢到 Attribute 锁谁赢，所以 FAIL 结果或顾问决定可能抢在撤回前面。README 自己也承认了。按 skill `core/patterns.md` 的 "Cancel with child Flows"（撤回 Channel 放在每个 wait 的第一位），或 `core/step.md` 的 "List the cancel condition first"，就能避免。
- rubric 没覆盖的缺点：(1) 家访要等人工调用 `checkVisit` RPC 才去问 visit service，没人调用就要等满 21 天按 FAIL 结束；(2) 家访被家访团队自己 stop 后不会回报，申请会一直卡在 VISIT_PENDING（README 承认没有 reconciliation）；(3) 在 COUNSELOR_PENDING 阶段撤回时，`stoppedVisitNumber` 也会写入已经结束的家访号，staff 看到的"被停止的家访号"不准确；(4) 遇到锁冲突时 controller 的 withdraw 和 decide 不重试，`core/rpc.md` 要求有界退避重试。
- rubric 没覆盖的优点：`StartVisit` 在 STARTING 状态被撤回时会跳过启动家访（visit 号固定，可以安全地 stop）。`ReportVisit` 把 not-active 和 closing 当作申请已关闭。家访的 21 天上限用 Flow 内的 Timer 实现，partner 直接启动的家访也同样受限。
- 第 3 和第 7 项按评分规则第 2 条判通过：用 RPC 加锁加 StepMovement 代替 Channel，持久性和串行化的保证相同。
- 13/14
