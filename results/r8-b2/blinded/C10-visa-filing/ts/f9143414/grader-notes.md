# C10-visa-filing / f9143414 评分笔记

- 总体：结构清楚，compile 和 visualize 都通过。提交用 Flow ID 作 reference，5 次重试后经 `ExecuteFailure` 进入可重复的 `RecordSubmissionFailed`；轮询走 WaitFor Timer shape，一次 lookup 带 `AbortSignal`；14 天走 `FlowTimeoutPolicy.HANDLER` + `handleTimeout`；取件走 RPC -> Channel -> `AwaitPickup`。
- 最严重的 Dex 规则问题（item 4）：3 天期限靠 `round * CHECK_POLL_INTERVAL_MS` 估算（`src/visa-flow.ts:230-233`），没有持久的 3 天 Timer 或 watchdog。lookup 耗时、重试 backoff 和排队都会让实际时间超过 3 天。
- item 10：`SecurityCheck` 和 `SubmitApplication` 持有 `viewRevision.lock()` 去调用 portal，而 `selectPickupSlot` RPC 也取这个锁。controller 的 RpcLockConflict 重试总共约 1.5 s，比可能的 20 s 持锁短，用户会拿到错误。
- item 6/9：解答完全没有用 Stream，而是用 revision watermark + `waitForAttributeMatch`。按评分规则 2 判为通过：每次 Execute 最多提交一次 check 变化，相邻两次变化之间隔着 30 分钟的 Timer，所以 watermark 合并不会丢变化；Attribute 本身就是持久记录。rubric 没有考虑到这种不用 Stream 的设计。
- 已核实：`doubleCodec` 的 Attribute 未设置时 `get` 返回 0（SDK 1.45.16 `invocation-context.js` `defaultValue`），所以 revision 自增是安全的。
- rubric 未覆盖的点：`RecordExpiryFailure` 只能从 `timeoutHandlerOptions` 进入，所以有 `unreachable_step` 警告（README 有说明，不计分）。超期后继续每 2 小时查一次，迟到的结果仍会被采纳，这是合理的业务选择。handler 不管有没有 case number 都按 reference 撤回，比跳过更稳妥。
- 能避免失败的 skill 指导：
  - item 4：`core/patterns.md:369`（round 编号只限制检查次数，不限制经过的时间；硬期限用 Flow timeout 或 watchdog Timer）和 `:417`（watchdog 与记录结果的 Step 共用一个 Attribute lock）。
  - item 10：`core/step.md:140` 和 `core/self-check.md:35`（在 RPC 也会取的锁下不做外部调用；先在锁内提交，再由下一个不加锁的 Step 调用）。
- 结果：9/11
