# cfface5b 评分笔记 (Python)

- 整体质量良好：无锁 `place_bid` 发布到 Channel；`AwaitAuction` 声明顺序 bids 在 close 之前；卖家结束和 30 天到期两条路径都用 `force_complete_if_channels_empty(BIDS)` 原子排空，晚到出价会恢复拍卖。
- 主要缺陷是保留规则：`RecordBid` 第 68-69 行在 `current` 为空时额外删除一个 chunk，导致在 chunk 边界之后只保留 1951-2000 条，丢掉了"最近 2,000 条"中的一部分（第 8 项失败）。也没有记录最旧保留 chunk 的状态字段，只在 controller 里推算。
- 每次执行只取一条出价并分两个 Step 记录（`AwaitAuction` -> `RecordBid`），正确但吞吐低；rubric 将 `ForOne` 列为可接受。
- 金额改为整数美分，可接受；SDK 固定 1.45.16（非最新 1.45.17）。
- 读路径先读 STATE 再单独读 chunk，两次调用之间 chunk 可能被归档，存在小的读一致性窗口（rubric 未覆盖）。
- 若按 skill 中 sequentially chunked AttributeMap 模式只在归档时删除"40 个之前"的整块 chunk，并用状态字段记录最旧保留 chunk，即可避免第 8 项失败。

15/16
