# C10-visa-filing / e121ba4f 评分笔记

- 总体质量：结构清晰、紧凑。Polling 用 WaitFor Timer 形态（WaitFor 只等 Timer，Execute 做一次 lookup），submit 用 Flow ID 作为 reference，配 5 次重试和 ExecuteFailure 恢复 Step，14 天 Flow timeout 配 handler，Attribute + revision 配 wait_for_attribute_match 做实时状态。compile 和 visualize 都通过。
- 最严重的 Dex 规则违反（item 10）：`PollSecurityCheck`、`SubmitApplication` 和其他 Step 的 execute lock 都是 `phase.lock()`，`choose_pickup` RPC 也拿这把锁。portal 调用（submit、每轮 lookup_check，含重试 backoff）都在锁内，这段时间里 RPC 会遇到 lock conflict。
- item 4 失败：3 天上限 `Poll.due_at` 在 SubmitApplication.execute 里由 Worker 时钟 `datetime.now()` 算出，放在 Step input 里带下去；每轮 wait_for 再用 Worker 时钟算剩余时长。rubric 明确把这种写法判 fail。超期判断和结果提交在同一个 Execute 里，彼此互斥，这一点是正确的；问题在于时间锚点不是 durable 的起点。
- 其他观察：`deadline_reached()` 在每个 Step 里用 Worker 时钟加 `flow_started_at` 返回 dead_end。DeadEnd 不会关闭 Flow，timeout handler 仍会运行，所以不出错，只是多余。`lookup_check` 是同步调用，没有 client timeout（属于建议项，不计分）。check overdue 之后仍每 15 分钟继续 polling，之后出结果会覆盖 phase，可以接受。
- rubric 漏掉的点：没有检查 timeout handler 和 Step 共用 phase 锁的情况（handler 要等正在进行的 lookup 结束）；也没有检查 revision 计数器这种 Attribute-match 写法（它能可靠捕捉每次变化，写得好）。
- 能避免失败的 skill 指引：core/step.md 第 139 行"Under a lock that an RPC takes, make no external call"（item 10）；core/step.md 第 198 行和 python/primitives.md 的 `context.flow_started_at`，以及 Deadline watchdog 模式（与 polling 同时启动的 AnyOf(Timer 3 days, check-finished Channel)），或者在 submit 提交时记录一个 durable 的 3 天 Timer 起点，而不是在 input 里携带 Worker 时钟算出的时间（item 4）。

rubric_passed/rubric_total = 9/11
