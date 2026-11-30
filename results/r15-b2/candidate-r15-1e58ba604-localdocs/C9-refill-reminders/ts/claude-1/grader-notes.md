# 0bdd965f / C9-refill-reminders 评分说明

- 总体质量较高：一个 prescription 一个 Flow，`ScheduleFirstReminder` 在 Execute 里解析时间（rubric 接受的替代设计），`AwaitReminder` 用 `AnyOf(Timer, end-signal)` 等待，`SendReminder` 用 `rx-<flowId>-reminder-<n>` 调用真实 SMS 网关；services log 显示 timeout_after_apply 后重试被 duplicate 去重，没有业务 key 被重复 apply。
- 结束逻辑：RPC 在 `end-state` lock 下写结束原因并 publish；`AwaitReminder.execute` 持同一把 lock 检查 `end-state`，SMS 调用放在不持锁的 `SendReminder` 里，满足 rubric 第 2 条的设计要求。
- 最严重的 Dex 规则问题：没有违反硬性规则。小问题有：`SendReminder.execute` 用 Client 读自己 Flow 的 `end-state`（flow.ts:128）。skills 写了这种读法读的是最新已提交状态、不在 handler 的提交里，这里没有持锁，所以不出错，但设计比 Dex 自带的 lock 加 Step 拆分复杂；`clientProvider` 闭包在构造后才拿到 Client（app.ts:7-15），接近 post-construction wiring。
- rubric 没覆盖的方面：WaitFor 用 Worker 时钟 `Date.now()` 计算 Timer delay（flow.ts:100），参考答案用的是 Dex 提供的 `firstAttemptAt`；按 skills 这在容忍范围内，但 Worker 时钟偏差会让提醒提前或推迟。好的方面：长等待按 7 天分段（hop），漏掉的时段跳过而不是集中补发，有 `next-reminder-at` 方便药剂师查看。
- 手机号作为 Attribute 存在 Flow 状态里（PII），rubric 不评，但生产环境值得考虑放外部存储或加密。
- objective：compile pass；job.json 里 visualize 记为 "error"，visualizeFiles 为空，score.json 按 fail 记录，不影响 rubric。
- 如果按 skills 的 `Context` first-attempt 时间（typescript/primitives.md 的 Context 说明）和 SKILL.md 的 "Commits and isolation" 做，Date.now() 和 Client 自读这两处可以更简洁。
- rubric_passed/rubric_total: 9/9
