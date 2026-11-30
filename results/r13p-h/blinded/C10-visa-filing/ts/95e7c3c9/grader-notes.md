# 95e7c3c9 / C10-visa-filing 评分说明

- 总体质量高：WaitFor Timer 轮询 + 短 commit Step，独立 3 天 watchdog（AnyOf(Timer, check-finished Channel)，共享 `application-state` lock），14 天 Flow timeout + HANDLER，`waitForAttributeMatch` 监听 `state-revision`。所有调用都走 provided services，`services-summary.json` 没有重复 apply 或多 reference。
- 客观检查：job.json 里 visualize 是 `error`。原因是 harness 安装 TypeScript 失败，不是代码问题。我在 harness 的副本里重跑 `dexcli visualize src/visa-flow.ts --schema-version 2.0`，结果 `valid: true`、没有 diagnostics，所以记为 pass。
- 最严重的 Dex 规则问题：RPC `selectPickupSlot` 也拿的 `application-state` lock，被 `SubmitApplication`（portal submit）、`WithdrawExpiredCase`（submit/withdraw）和 `NotifyTravelerOfExpiry` 在外部调用期间一直持有（`src/visa-flow.ts:25,:275,:295`）。这违反 skill 的「Short locked methods」（dex-app-builder/SKILL.md:408）。实际影响小：这些阶段 RPC 本来就返回 false，controller 把 lock 冲突映射成 503。rubric 第 10 项只管 status call 和 polling wait，所以不扣分。
- 第 1 项没用「retry 5 次 + ExecuteFailure」，而是把 422 当正常分支，用 committed 计数器数到第 5 次拒绝。transport 错误另走 executeRetry + ExecuteFailure 回到重提交。保证相同，按替代方案通过。
- rubric 没覆盖的好设计：submission 状态不确定时（`submission-may-exist`），到期后用同一 reference 重放来取回 case number 再 withdraw；所有通知带稳定 key。
- rubric 没覆盖的风险：每 15 秒一轮，每轮两个 Step，而且 check overdue 之后仍继续轮询到 14 天，单个 run 可能有 10 万级 Step 执行，接近 run 历史和限制的压力。轮询间隔不计分；用 skill 的 heartbeat 轮询形态或更长的间隔可以避免。
- 业务解读：overdue 之后不结束申请，之后的 approved 仍然进入 pickup（README 有说明）。prompt 允许这样读。
- 3 天 deadline 用 Worker 时钟 `Date.now()+3d` 写进 Attribute，WaitFor 里计算剩余时间。这是一次性 durable Timer，不是 input 里携带的 deadline，可以接受。
- 11/11
