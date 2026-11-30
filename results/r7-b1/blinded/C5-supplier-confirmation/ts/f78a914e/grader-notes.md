# f78a914e 评分笔记（C5-supplier-confirmation）

- 整体质量高：完整照搬 skill 的 Decision with Deadline + "Close a reply window with an Attribute lock" 模式：三个 RPC 加 closed 锁、只 publish 并关窗；等待 Step 用一个四成员 AnyOf，Execute 加锁、短重试预算，Timer 胜出时用 size 快照转 TakeRecordedDecision；fulfilment 放在独立 Step，用 flowId 作幂等键。
- 控制器覆盖 start/confirm/decline/cancel/read，处理 RpcLockConflictError 有界重试、关闭的 Flow 回报 outcome。编译和 visualize 均通过；visualize 只有一条 start_input_unresolved 警告（void 输入，无影响）。
- 最严重的 Dex 规则问题：无硬性违规。较小的问题：waitFor（purchase-order.ts:25）用 Date.now() 与 flowStartedAt 计算剩余时长，并向上取整到秒；skill 只要求固定的 Timer(48h)，这种写法接近 self-check 里"从时间戳和时钟算剩余窗口"的反模式，但不影响持久性和决策。
- rubric 漏掉的点（不利）：窗口锁让确认和拒绝变成"先提交者胜"，与"同时到达时确认优先"相冲突。后到的确认会拿到 lock conflict，或在窗口关闭后收到 'closed'。README 明确承认无法保证这一点。AnyOf 的声明顺序因此几乎不起作用。rubric 第 4 项只检查声明顺序，所以判为通过。参考答案不加窗口锁，以保留这一优先级。
- rubric 漏掉的点（不利）：按 skill 的说法，窗口锁把业务截止点从 Timer 触发时刻推迟到加锁的 Execute 拿到锁的时刻。在 Worker 宕机期间，48h 之后到达的确认仍可能被接受并生效。README 对此也有说明。这是 skill 认可的取舍。
- rubric 漏掉的点（有利）：RPC 用窗口锁向调用方如实返回 recorded/closed，不会出现"返回成功却被忽略"的情况；outcome 区分了 buyer 和 deadline 两种取消。
- 结果放在 Attribute，而不是完成输出（可接受）；gracefulComplete() 没有输出值，读取依赖 run 保留期。
- 可避免问题的 skill 指引：core/patterns.md "Declaration order ranks only Channels that are ready... see Arbitrate by business priority"。如果按 business priority 做仲裁，例如不让排队中的拒绝挡住确认，就能同时保住窗口语义和确认优先。
13/13
