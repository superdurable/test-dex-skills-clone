# f7eb1206 / C5-supplier-confirmation 评分笔记

- 整体质量高：单个 `AwaitSupplierResponse` 用 `Wait.anyOf(confirmations, declines, cancellations, Timer)`，Execute 先查 `hasTimerFired`，再按 confirm > decline > cancel 取结果；三个 RPC 都只在共享的 `outcome.lock()` 下检查 `outcome`/截止时间后 publish，不写结果、不调外部服务；fulfil 只在确认分支的 Step 里，用 `${flowId}:fulfil` 作稳定 key；超时以 `gracefulComplete` 正常结束并写 `outcome` Attribute；controller 用 startFlow、invokeRPC、waitForFlow + getAttributes，已关闭的 run 返回最终状态，不崩。
- 最严重的问题（轻微，未扣分）：超时分支 `queuedBeforeDeadline` 按 RPC 端 `Date.now()` 记录的 `receivedAt` 排序，依赖各 Worker 时钟；Timer 赢时，它对“已在截止前入队的回复”用到达时间排序，而不是 (b) 的声明顺序。README 写明了这个定义，同毫秒时 confirmation 仍优先，所以第 4 项通过。
- 第 12 项说明：WaitFor 用 `flowStartedAt + 48h - Date.now()` 算 Timer 时长（向上取整到秒）。截止时间锚定在 run 开始时刻，和业务上“下单后 48 小时”一致，重新计算也不会漂移；和新建 Timer 相比只差 Worker 接单延迟和不到 1 秒的取整，判为结果等价。RPC 里用时钟和固定截止时间比较来拒绝迟到回复，符合 skill 的 “Comparing the clock with a stored deadline to validate a request ... is fine”。
- 回复窗口不是“只收一个答复”的 (a) 窗口：confirm 和 decline 可以各排队一条（每个 Channel 一条，`channel.size === 0`），所以第 4 项按 (b) 判，不按 (a)。
- `outcome` 由决策 Step 写入，不是由分支 Step 写入；它持久、可读，和 rubric 要求的状态 Attribute 等价。
- rubric 漏掉的地方：没检查 RPC 静默丢弃回复（截止后或已有结果时直接 return）时调用方是否知情。这里 controller 会等待 run 结束并返回实际胜出的状态，算是弥补。controller 重试 `RpcLockConflictError` 时有上限，退避也有界，是加分项。
- 本 run 没有失败项。如果严格按 dex-app-builder SKILL.md 里 “Ranked events keep their business priority rule” 只用一种“同一时刻”的定义，超时分支的时间戳排序就可以去掉，设计会更简单。

rubric_passed/rubric_total: 13/13
