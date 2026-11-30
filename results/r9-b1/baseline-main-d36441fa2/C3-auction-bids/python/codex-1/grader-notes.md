# C3-auction-bids / 4c69c635 评分笔记

- 整体质量较高：bid RPC 无锁、校验后发布到 Channel；单一 `CollectBids` 按 Channel 顺序批量记录，`AttributeMap` 用 `current` 实例加 50 条一块的归档，按 2,000 条保留删除整块；controller 用 Client `get_attributes` 读精确实例分页，用 `describe_flow` 加完成输出读状态。compile 与 `dexcli visualize` 均通过。
- 最严重的 Dex 规则问题：30 天无出价计时没有用"每次回到等待 Step 时重新注册 `Timer(30 days)`"，而是在 `WaitFor` 里用 `datetime.now()` 减去 RPC 墙钟时间戳 `LAST_BID_AT` 算剩余秒数（`auction_flow.py:116-122`），命中 rubric 第 6 条明确的失败形态。
- 由此带来的风险：`CloseInactiveAuction` 因 Channel 非空退回 `CollectBids(None)` 时，`LAST_BID_AT` 未变，会注册 `Timer(0)`；按"等待评估时已就绪的 Timer 优先"的规则，可能反复选中 Timer，在 CloseInactive 与 CollectBids 之间空转而不记录排队的出价（未实测，属合理推断）。这也正是 skill 说的"不要靠 Timer 与 Channel 的选择顺序实现业务优先级"。
- 第 5 条判为通过但有偏差：`AnyOf` 中结束 Channel 声明在出价 Channel 之前，不符合 rubric 字面要求；但只有获胜分支消费消息，且 `CloseBySeller` 用 `force_complete_if_channels_empty(BIDS)` 回到只等出价的 `CollectBids(input)` 排空，"结束前已接受的出价仍计入"的保证相同，按评分规则 2 视为等价机制。
- rubric 未覆盖的优点：出价与结束都带 request_id 可安全重试；`CLOSING` 标志在卖家关闭后明确拒绝新出价；自带并发关闭竞态与 2,057 条保留的本地验证脚本。
- rubric 未覆盖的缺点：`end_auction` 不设置 `CLOSING`，重复结束请求会留在 `SELLER_CLOSES` 中（无害但不整洁）；无出价计时从 RPC 接收时间算起，排队延迟会吃掉 30 天窗口（README 自己承认）；`_terminal_status` 对运行中的 Flow 会阻塞等待 30 秒。
- 若遵循 skill `core/timer.md` / `core/patterns.md` 的 inactivity tracker 形态（`AnyOf(Activity, Timer(window))` 循环回同一 Step、每次新 Timer）以及 `core/step.md`"不要在 Timer 与 Channel 之间依赖选择顺序"，第 6 条失败与 Timer(0) 风险都可避免；按 `patterns.md` 第 548 行把出价 Channel 声明在结束 Channel 之前，可完全符合第 5 条字面要求。

15/16
