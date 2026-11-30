# d0d75078 grader notes (TypeScript)

- 整体质量中上：轮询有单次超时、心跳和取消信号；每次变化都提交 Attribute 并写 Stream；controller 先取最新 resume token，再读快照和长轮询，读取方式做得最好；14 天 handler 机制正确，并配了 handler options 和失败路由。
- 最严重的问题：3 天 watchdog 触发后无条件记录 "check overdue" 并通知员工，没有与记录结果的 Step 共享锁，也不检查检查是否已结束，与轮询提交 approved 或 refused 存在竞态。
- 14 天截止：测试 test/visa.test.ts:139-145 绕过 controller，用 `timeoutMs: 2_000` 启动 Flow（理由是"server 不暴露可跳过的 Flow timeout Timer"），按 owner 规则判 fail。3 天 Timer 的测试用了 skipTimer，做法正确。
- 次要问题：Notifier 接口没有显式的幂等契约，但传入的 subject 每个申请固定，和其他 run 的 reference key 一样强，item 1 判 pass。
- rubric 未覆盖：`RecordExpiryCleanupFailed` 被 analyzer 报 unreachable，这是 handler 失败路由的可视化限制。
- 失败项原因：
  - item 4: `agent-slip` — core/patterns.md:319 "The watchdog and the Step that records the result declare the same Attribute lock... declares the work overdue only while it is still unfinished."
  - item 8: `agent-slip` — core/flow.md:148 "SkipTimer can fire it early"，core/testing.md:37 "Fire and skip Timers"。可能还有 `docs-gap`：skills 和 TS primitives 没说明怎样在 skipTimer 里定位 Flow timeout 的 Timer。

rubric: 9/11
