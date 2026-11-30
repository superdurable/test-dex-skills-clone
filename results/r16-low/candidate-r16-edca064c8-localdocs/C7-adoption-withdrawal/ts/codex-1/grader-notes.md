# dd9ee6c9 / C7-adoption-withdrawal 评分笔记

- 总体质量高，但设计偏重：没有用 Channel 和 SubFlow，而是用 Client 启动 top-level `HomeVisit` Flow 并跟踪确切 run；withdraw 和 proposeDecision RPC 共用 `applicationState` lock，用 `cancelingSteps`/`nextSteps` 推进 Step，并且用一秒的 durable Timer 窗口（定义 5(c)，README 写明）保证 withdrawal 优先。
- 编译通过。visualize 在 harness 中报 `error`，`visualizeFiles` 为空。我在 scratchpad 重跑时因为 workspace 没有 `node_modules/typescript` 而 `typescript_analyzer_failed`，属于环境问题。agent 自己生成的 `.dex-verify/graphs/*.json` 是 `valid: true`，因此记为 skipped。
- 最严重的 Dex 规则问题：`PollVisit`（`src/home-visit.ts:20,97`）和 `CheckHomeVisit`（`src/adoption.ts:40,129`）都用 2 秒 WaitFor Timer 轮询，持续时间按文档可达 3 周，每个 Flow 约有 90 万次 Step 执行记进 history。skill `polling-and-timers.md` 要求几秒以内的间隔优先用 heartbeat，或者把 Timer 间隔拉长。rubric 没有评这一点。
- rubric 没覆盖的优点：booking reference 用 run ID，partner 已启动的 visit 可以 claim，在 starting_visit 阶段 withdraw 时会先 reconcile 再清理，预约前取消用同一 reference 绑定，stop 之后等 provider 确认才记录 `stoppedVisitNumber`，超时 handler 也会调 provider cancellation。
- rubric 没覆盖的风险：withdraw 后，如果 provider cancel 一直失败，`RetryCancellation` 会无限循环，申请会一直停在 cleanup pending。自定义 stop RPC 替代 Client `StopFlow` 能达到同样的保证，但代码更复杂。如果 visit 被别人 retry 成新 run，`outcome()` 返回 unavailable，不会取消新 run 的预约（README 声明这种 run 相互独立）。
- 按 skill 指导可避免的问题：按 polling 决策表选 heartbeat shape，或用更长的间隔；按 core patterns 用 SubFlow Condition 加 withdrawal Channel，可以省掉大部分跨 Flow 的轮询和 lock 重试代码。
- rubric_passed/rubric_total: 14/14
