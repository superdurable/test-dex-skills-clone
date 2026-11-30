# fb22b004 / C5-supplier-confirmation 评分笔记

- 总体：设计完整且自洽。单一 Flow，`AwaitSupplier` 等待 `AnyOf(ORDER_CHANGED, 48h Timer)`；RPC 在与 Execute 共享的 `ORDER` 锁下记录回复/取消并同 commit publish；`DecideSupplierReply` 在同一 admission second 结束后落定 outcome；confirmed 才调用提供的 fulfilment 服务。compile 与 visualize 均通过；services-log 3 次 hand_over 各一个 PO，无重复 apply。
- 最严重的问题（未扣分）：把 "the same moment" 定义为"相对 Flow start 的同一个 1 秒桶"，用 Worker 本地时钟（RPC 中 `datetime.now`）判定。两个相距 0.2 秒的回复是否算并列取决于桶边界，且依赖 Worker 与 Server 时钟同步（README 已声明）。它保留了 confirmation 优先级（decline 永远替换不了 confirm），满足 rubric item 4 的"不丢优先级"，但不是 (a)/(b) 中任一定义，属于更复杂的第三种定义。
- 记录（不扣分）：两个 WaitFor 用 `datetime.now` 计算 Timer 时长，锚定 `flow_started_at`，向上取整，结果等价；RPC 的 48h 硬截止同样锚定 Dex 时间，属 skill 的 hard cutoff 写法（但 deadline 未存 Attribute，而是从 `flow_started_at` 推导，等价）。
- 记录：锁住的 `AwaitSupplier`/`DecideSupplierReply` Execute 没有显式的短 retry budget；skill「Close a reply window」建议给锁住的 Execute 短预算，因为 Step 在 backoff 期间持锁，RPC 的 lock_wait 只有 2 秒。
- 记录：`HandOffToFulfilment` 只允许 1 次 attempt，失败即走 `RecordHandoffFailure` 并 `force_fail`；理由是服务未承诺去重。临时网络错误会让已确认订单直接以失败结束，需人工对账；rubric 未覆盖这一取舍。
- rubric 漏掉的：单一无数据 Channel + 状态 Attribute 路由的形态（对应 skill 的 locked round 精简版）被 item 1/2 的变体条款覆盖；rubric 对"自定义时钟桶的 tie 定义"没有明确规则，本次按 item 4 "只 fail 丢掉优先级的设计" 判 pass。
- 若遵循 skill「Arbitrate by business priority」直接选用 commit order（Close a reply window）定义，可去掉 Worker 时钟依赖与额外的 tie 等待 Step，设计更简单。

13/13
