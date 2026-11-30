# e33f3c50 grader notes

- 总体：完整实现了 inbound event loop。RPC 只做 validate 和 publish；`AwaitBids` 是 `BIDS` 唯一的消费者和写者，用 50 条一块的 AttributeMap 加保留规则存出价。结束时先排空出价 Channel，fallback 回到 `AwaitBids(ending)`，和 skill 一致。读路径用 Client 精确读取需要的 chunk。
- `dexcli visualize` 只有一个 `unused_resource` 警告，按规则算通过。
- 潜在 bug（rubric 没覆盖）：`place_bid` 和 `end_auction` 直接调用 `LOT_STATE.get(context).status`（flow.py:251,267）。`OpenLot` 提交之前这个值是 `None`，会抛 `AttributeError`。所以 lot 刚启动的瞬间到来的有效出价会报错。应该用 `or LotState()` 兜底，或者在 start options 里设置初始值。
- 设计耦合：读路径用 `NEXT_SEQ - RETAINED_BIDS` 推出最旧保留位置，而不是存一个显式的 oldest-kept 字段。这样读路径就绑定了 `CHUNK_SIZE` 和 `RETAINED_BIDS` 这两个持久布局常量，以后改它们要兼容旧数据。
- 小问题：`before_seq=None` 时分两次 `get_attributes`，两次之间状态可能变，结果不一定一致。
- 好的一面：金额用 Decimal 文本，避免浮点误差；controller 演示了 3,000 个并发出价和 unsold 场景。
- 哪条 skill 指导能避免：
  - 启动竞态：`python/patterns.md` 示例里的 "An unset list Attribute reads as None"，以及 `TRANSCRIPT.get(context) or []` 的写法。
  - 显式保留字段：`core/patterns.md` 的 "Keep the next sequence, retained range ... in a small Attribute"。

16/16
