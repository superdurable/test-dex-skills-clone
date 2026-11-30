# C3-auction-bids / 2d521a3c 评分说明

- 总体：代码整洁，compile 和 `dexcli visualize` 都通过（3 个 warning）。校验、分页、保留 2,000 条、controller 都做得好，但核心流程没用 inbound event loop，而是 RPC 加锁直接写状态。
- 最严重的 Dex 规则问题：`place_bid` 带 `lock_attributes=(AUCTION.lock(),)`，对 `AUCTION` 做 read-modify-write（auction.py:148-165）。并发出价会拿到 `RpcLockConflictError`，只能靠 controller 无限重试兜底（controller.py:73），违反 "valid bid must never be refused"。`AwaitInactivity` Execute 持有同一把锁时，所有出价也会冲突。
- 30 天不活跃：Timer 时长由存下的 `last_bid_at` 和 `datetime.now` 算出，unsold 由时钟比较决定（auction.py:102-135），不是每次循环新建 Timer 再看 `HasTimerFired`。
- 卖家结束：只写 Attribute 并取消 Step，run 永远开着、没有活跃 Step，也没有 Flow timeout（README 自述是有意为之），每个已结束的 lot 都会留一个打开的 run。
- 用替代机制判 pass 的条目：3 和 5（锁让写入串行，接受即提交，结束时不会丢出价）；7 和 8（每条出价一个 AttributeMap entry，按 sequence 删除最旧的，等价于分区布局）。
- 另一个问题：生产代码里留了测试用的 `IDLE_SECONDS` Attribute（auction.py:85），`dexcli` 报 unused_resource。
- rubric 没覆盖到的好的方面：controller 在重试之间沿用同一个 request ID，start 带 `ignore_already_started`，分页时会处理读取中途过期的记录。
- rubric 没覆盖到的坏的方面：controller 在锁冲突时无限重试，没有上限；超出保留窗口的 cursor 返回空页，但不说明原因。
- 能避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md#idle-timer-with-resolution` 和 `references/python/patterns.md` 的 Inbound event loop（RPC 只 publish，一个 Step `any_of(bids.at_least(1), end.for_one(), Timer)` 循环，结束 Step 用 `force_complete_if_channels_empty`）可同时修好 2、4、6；`channels-and-updates.md:56`（RPC 不写 Step 读或锁的 Attribute）；`step.md:91`（Dex 不会因为没有活跃 Step 就关闭 Flow，要用 completing decision）。

13/16
