# C8 run 7ed0b292 评分笔记

- 总体质量高：单个 `ParkingAgreementFlow`，锚定式 6 小时 Timer + `GoToMany` 保证节奏不漂移；`ChangeNextExport` 用 Override Attribute + 按 export 号 keyed 的 `schedule-wake` ChannelMap 唤醒 wait；失败路径 `bookExport` -> `recordFailure` -> `awaitDecision`，decision 按 `export+round` keyed，旧 round 的残留消息无法决定下一次失败。
- 完成逻辑用 Done 计数 + `GracefulComplete`，不会在有待决失败时结束；reference 由 FlowID + export 号生成，跨重试和 operator retry 不变；`collectTakings` 先冻结金额再记账，设计周到。
- 最严重的 Dex 规则问题（未计分）：`collectTakings` 用默认 Step 选项（heartbeat 默认 1 分钟、server 默认 retry、无 `ExecuteFailure` 路由）。若真实汇总是 2 小时 export 中耗时的部分，会因 heartbeat 超时反复重试，也不会进入 operator 路径。`bookExport` 的 method timeout 正好 2h，没有余量（reference 用 2.5h）。
- 次要问题：`failed-exports` 的写入靠 `totals` 锁做代理锁串行化（`recordFailure` 和 `ResolveFailedExport` 都锁 `totals`），保证成立但 dexcli 报 `lock_requirement_not_declared` 警告；更规范的做法是 AttributeMap 精确 instance lock 并声明 `WritesRequireAttributeLock`。
- 次要问题：`AgreementInput.DemoReject` 这种演示开关进入了业务 start input 和持久 Attribute；operator 做 retry/skip 时还要提供 round，略增加操作负担（换来防止残留消息的保证）。
- rubric 遗漏：未检查 export 中非记账 Step（汇总）的超时和失败路径；未检查 run-now 是否需要指定 export 号（这里需要，作为防误操作的检查是合理的）。
- 对应 skill 指引：Step 选项中关于长任务设置 `ExecuteMethodTimeout`/`HeartbeatTimeout` 的规则覆盖 export 的每个 Step；Attribute lock 规则中“多个写者声明锁需求并使用同一精确锁”的要求可消除 visualize 警告。
- rubric_passed/rubric_total: 12/12
