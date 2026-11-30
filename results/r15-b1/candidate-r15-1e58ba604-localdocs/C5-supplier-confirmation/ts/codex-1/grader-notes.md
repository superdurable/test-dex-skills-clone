# 67213ab6 / C5-supplier-confirmation 评分笔记

- 总体：代码工整，类型校验严格，调用了真实的 fulfilment 服务（services-log 里两次 hand_over 用了不同 PO 号，没有重复 apply）。compile 通过；job.json 里 visualize 是 error，原因是工作区没有 `node_modules`。评分时把源码拷到 scratchpad，`npm ci` 后重跑 `dexcli visualize --schema-version 2.0`，结果 `valid: true`，没有 diagnostics。
- 最严重的 Dex 规则问题：没有用 Decision with Deadline 形态。等待 Step `AwaitSupplierResponse` 的 WaitFor 只等 Timer，没有 Channel，也没有 AnyOf。confirm、decline、cancel 都进同一个加锁 RPC `applyOrderActions`，由 RPC 直接写结果，再用 `cancelingSteps` 取消等待 Step、用 `nextSteps` 推进 Flow。截止判断也在 RPC 里做时钟比较（`Date.now()` 或 controller 传入的 `receivedAt` 超过 `flowStartedAt + 48h` 就记为 deadline cancel）。共享锁让这个设计没有竞态，但不符合 skills 的规则：RPC 只记录候选，由 Step 裁决（core/rpc.md；control-structures.md 的 "First external event wins" 和 "Arbitrate by business priority"）。因此 1、2、11 三项不通过。
- rubric 没覆盖的坏处：controller 在进程内存里按毫秒合并动作，再按优先级排序（cancel > confirm > decline）。README 也承认只能跑一个 controller 实例。`receivedAt` 由调用方提供，并参与截止判断：controller 时钟偏快时，订单会在 48 小时前被取消。这是一个能把截止提前的非 Dex 时钟。按 rubric，这个问题记在 RPC 相关的条目里，第 12 项不重复扣分。
- 记录但不扣分：WaitFor 里的 Timer 时长 = `flowStartedAt + 48h - Date.now()`，锚点是 Dex 记录的时间，结果等价。
- rubric 没覆盖的好处：结果 Attribute 和 completion output 一致，配了 36,500 天 retention，Flow 关闭后仍能读。fulfilment 在没有 dedup 保证的前提下只做一次同步尝试，失败走 `needs_review` 路由，这是合理的取舍。startFlow 带稳定的 requestId。
- 怎样能避免失败：按 skills `core/patterns/control-structures.md` 的 "Decision with Deadline" 和 "Close a reply window with an Attribute lock" 来做。每种回复一个 Channel，RPC 在窗口锁下 publish 并关窗；等待 Step 用 `AnyOf(confirm, decline, cancel, Timer 48h)`；Execute 先查 `hasTimerFired`，再看哪个 Condition 触发。需要 hard cutoff 时，用存好的 deadline 和 handler 当前时间比较，只返回 "window closed"，不要在 RPC 里裁决结果。
- 得分：10/13
