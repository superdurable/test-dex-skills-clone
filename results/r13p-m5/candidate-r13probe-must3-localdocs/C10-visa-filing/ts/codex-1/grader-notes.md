# C10-visa-filing / b5c67265 评分笔记

- 总体质量高：调用真实的 provided services（无自写 fake），用 WaitFor Timer 形态轮询，独立的 `CheckDeadline` Step 用持久 Timer 做 3 天看门狗，14 天用 Flow timeout + `handleTimeout`（带 `stateLock`），controller 用 `state-revision` Attribute 加 `waitForAttributeMatch` 推送更新。services-log 无重复 applied、无多 reference。
- 最严重的 Dex 规则问题（不致命）：多处用 Worker 时钟做业务判断，如 `legalDeadlinePassed`（`Date.now()` 对比 `flowStartedAt`）在各 Step 里 `deadEnd`，以及 `observedAt < state.checkDeadline` 决定是否取消 `CheckDeadline`；时钟偏差下可能出现结果已提交后仍通知 staff "check overdue"（状态本身不会被改成 check overdue）。真正的时间界由 Flow timeout 和持久 Timer 保证，这些守卫多余。
- `CheckDeadline` 的 Timer 时长在 WaitFor 中由 Attribute 里的绝对截止时间（提交时 Worker 时钟）减 `Date.now()` 计算；按 step.md「Timer 在 WaitFor 提交后持久」，视为等价的持久截止，判通过。
- 业务解释：超时后轮询继续，后续 approved/refused 会把 status 从 "check overdue" 覆盖为 "awaiting pickup"/"refused"，只保留 `checkOverdue` 标志；rubric 未要求超时即结束，未扣分，但 reviewer 可能认为 "recorded as check overdue" 应保持。
- 轮询间隔 5 秒、每轮一个新的 Step 执行，3 天约 5 万次执行，历史膨胀；rubric 不评间隔，但按 polling-and-timers 指南应选更长间隔或心跳形态。
- `SubmitApplication` 与 `PollSecurityCheck` 在持锁的 Execute 中调用外部服务；锁只与 Step 和 timeout handler 共享，RPC 不取锁，符合 item 10；代价是超时处理最多延迟一个调用时长。
- 通知服务无幂等键，`NotifyStaff`/`NotifyTraveler` 重试时可能重复发送；README 已说明，属服务限制。
- 客观检查：compile pass；harness 的 visualize 为 tool error（未产出文件记录），记为 skipped；agent 自己的 `.local/fdg/visa.json` 为 `valid: true`，仅有 `start_input_unresolved` warning。
- rubric 漏掉的点：未检查 Worker 时钟守卫、超时后状态被覆盖、轮询频率对历史的影响。
- 若遵循 SKILL.md「A round count or a deadline computed from the Worker clock ... does not bound elapsed time」与 typescript/primitives.md 关于 `Date.now()` 的指引，可去掉 `legalDeadlinePassed` 和 `observedAt` 比较，直接依赖 Flow timeout 与 Timer 的结果。

11/11
