# 7d795b08 / C3-auction-bids 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过；单个等待 Step `RecordBids` 是 `bid-inbox` 唯一的消费者和写者，RPC 不加锁、只校验后 publish，30 天 Timer 每轮重新注册，50 条一块的 AttributeMap 保留 40 个归档块并删除更早的块，controller 用 `get_attributes` 按需读块分页。
- 与参考不同：出价和结束请求共用一个 FIFO Channel（`InboxMessage::Bid/End`），而不是两个 Channel 加声明顺序。FIFO 本身保证"结束前接受的出价先记录"，再加上 `force_complete_if_channels_empty` 兜底 drain，保证等同，第 5 项按替代机制判通过。
- Timer 获胜时先查 `BID_INBOX.size`，有排队消息就回到自身再处理（flow.rs:257-262），符合 AnyOf "Timer 优先、未选中的 Channel 不消费" 的语义（SDK wait.rs any_of 文档），没有丢消息。
- 没有发现严重的 Dex 规则违规。
- rubric 没覆盖到的小问题：(1) Flow 没有初始 Step，`LOT_STATE.get_required` 依赖 controller 在 start 时传 initial attributes（controller.rs:70-79），别的调用方不传就会让 Execute 一直失败；skills 的 inbound-event-loop 和参考答案都用 `OpenLot` 这类首个 Step 写初始状态，可以避免这个问题。(2) Timer 判定 unsold 之后，drain 进来的出价还会被记录，但状态仍是 `EndedUnsold`，业务上自相矛盾；RPC 读 `LOT_OUTCOME` 只能缩小这个窗口。(3) 用 `f64` 表示美元金额，换算成分时四舍五入。
- rubric 没覆盖到的优点：Timer 用了 condition ID，测试辅助用 `skip_timer` 加执行序号；拒绝原因 controller 本地和 RPC 两边都返回。
- 失败项：无。
- rubric_passed/rubric_total: 16/16
