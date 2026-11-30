# 6f218cf1 / C5-supplier-confirmation 评分笔记

- 整体质量高：一个 `PurchaseOrderFlow`，等待 Step 用 `AnyOf(confirmations, declines, cancellations, Timer)`，Execute 先查 `hasTimerFired()`，再按 Channel 结果路由；fulfilment 在不加锁的 `FulfilOrder` 里；结果写进 `outcome` Attribute 并用 `gracefulComplete` 返回。
- 三个 RPC 都 lock `outcome`（所以是 transactional），和等待 Step 的 executeLock 共用这把锁；只写 `pending-*` 候选记录并 publish，从不写 outcome，已决后返回 `ALREADY_DECIDED`。
- 确认优先按定义 (b)：AnyOf 声明顺序加 `consumedDecision` 的遍历顺序；Timer 分支也优先取 `pendingConfirmation`。
- objective：compile 通过；visualize 记为 fail，但失败的只是 agent 自己的测试夹具 `.work/Tie.java`（缺 dex:group/explanation），真正的 `PurchaseOrderFlow.java` 0 错误。
- 最严重的 Dex 规则问题：无硬性违规。轻微点：WaitFor 用 `getFlowStartedAt()+48h - Instant.now()` 算 Timer 时长，RPC 用 Worker 时钟拒绝迟到回复；两者都锚定在 Dex 记录的开始时间，按规则属于结果等价，只记录不扣分。Worker 与 Server 时钟偏差很大时，Timer 触发后、Execute 拿锁前仍可能有回复被接纳并由 Timer 分支采用。
- 另一轻微点：`pending-*` 窗口一次可接纳多个回复（confirm 和 decline 都返回 `RECEIVED`），落败方的 RPC 也拿到 RECEIVED；controller 随后 `waitForFlow` 并读最终 outcome，所以调用方看到的结果是真实的。
- rubric 没覆盖的：controller 的 `waitForFlow` 只等 15 秒，没有捕获 `LongPollTimeoutException`；`invokeWithLockRetry` 对 lock conflict 做有界退避重试（符合 skill）。README 写清了“同一时刻”的定义和 Timer 取整。
- 如果 agent 把 `.work/Tie.java` 测试夹具也加上 `dex:group`/`dex:explanation`，或者不放在会被扫描的目录里，objective visualize 就会全部通过（SKILL.md “The graph reads from source”）。
- 若想去掉时钟依赖，可以参考 patterns.md “Close a reply window with an Attribute lock”：用一个 transactional 窗口 Attribute，由第一个回复关闭，Timer 用固定 48h。

rubric: 13/13
