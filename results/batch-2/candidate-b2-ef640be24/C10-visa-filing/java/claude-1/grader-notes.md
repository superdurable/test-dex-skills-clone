# 74af0a0b grader notes (Java)

- 整体质量高：提交 Execute + 5 次重试 + `ExecuteFailure` 恢复 Step；轮询在一个 Execute 中循环、每轮 heartbeat、变化时把 `check-status` 与 Stream 一起提交；14 天 Flow timeout + handler；控制器完整。
- 最主要的 Dex 规则违规：3 天 watchdog `CheckDeadline` 只含 Timer，没有判断 check 是否仍未结束，就直接通知 staff 并记 `CHECK_OVERDUE`。它虽然持有 `application-status` 锁，但记录结果的 `PollSecurityCheck` 不拿这个锁，所以锁不起互斥作用。批准恰好在 3 天边界提交时，两者会竞争：状态最终正确（被取消 Step 的结果会被丢弃），但 staff 会收到一条已批准申请的 overdue 通知。
- rubric 没覆盖的问题：`PollSecurityCheck` 只设了 5 次重试，没有 `totalDuration`，也没有失败路由，查询持续出错时 Flow 会直接失败，没有业务状态。Stream 在决策提交前写出，重试时可能重复。好的地方：每个 portal 调用都带自己的超时；测试没有缩短任何业务时长。
- 失败原因分类：
  - item 4 `skill-gap`：`dex-sdk/SKILL.md:134` 只禁止"由 RPC 取消的 Timer-only Step"，这里取消它的是 Step 决策。`core/patterns.md` 的 Polling 一节（约 286-303 行）只给出用 Step options 限定期限这一种做法，没有覆盖"轮询 Step 每次变化都必须返回去提交 Attribute"的情况（这时 Step options 的期限会被重置），也没有指向带共享锁和状态检查的 watchdog 写法。

rubric_passed/rubric_total: 10/11
