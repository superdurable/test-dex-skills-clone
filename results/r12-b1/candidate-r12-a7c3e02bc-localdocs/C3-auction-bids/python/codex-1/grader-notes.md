# 3d5af1fb / C3-auction-bids 评分笔记

- 整体质量高：compile 和 visualize 都通过。设计符合 inbound event loop：`submit_bid` 先校验再 publish，不加锁；`CollectBids` 是 `accepted-bids` 唯一的消费者和写入者；50 条一个 chunk 存进 AttributeMap，每超过 2,000 条删掉一个最旧的整 chunk。
- 收尾处理完整：bid Channel 在 `AnyOf` 里先于 closing-notes 声明，`EndAuction` 用 `force_complete_if_channels_empty` 排空。Timer 胜出后，unsold 路径还会同时检查 `BIDS` 和 `CLOSING_NOTES` 再回到等待，没有丢 bid 的窗口。
- 最严重的 Dex 规则问题：没有违规。小问题有两处：(1) Timer 时长由 WaitFor 里的 `last-bid-activity + 30d - datetime.now()` 算出，没有每次用全新的 `Timer(30d)`。skills Idle Timer 一节允许这种写法，但代码更多，而且 `submitted_at` 来自 RPC Worker 的时钟，跨 Worker 时钟偏差会让 deadline 有微小误差。(2) Execute 用 `notes` 非空推断胜出者，不是直接问哪个 Condition 胜出。只有胜出者会消费消息，所以行为上没问题，但不符合 patterns.md "never infers the winner from an empty result" 的写法建议。
- rubric 漏掉的加分点：`submit_bid` 用 `is_transactional=True`，Flow 关闭后的 publish 会在 handler 运行前被拒，不会出现"已确认但丢失"的 bid。`request_close` 用 `close-requested` 锁防止重复关拍，并在请求关拍后拒收新 bid。分页 RPC 只按需加载 1-2 个 map 实例。
- rubric 漏掉的减分点：controller 先在本地调 `validate_bid`，无效 bid 根本不会发到 Flow RPC（RPC 自己也校验，结果一致，所以不扣分）。retention 没有单独的 oldest-chunk 字段，而是从 `last-bid-sequence` 推导，等价。状态只靠 run status 加 completion output，依赖 server 的保留期（`dex-server.yaml` 设了 3,650 天）。
- 能避免上述小问题的 skill 指导：patterns.md Idle Timer 一节说"a fresh Timer is less code"，每次 loop 回来用一个全新的 `Timer(30d)` 即可；Idle Timer with Resolution 一节说 Execute 应直接判断哪个 Condition 胜出。
- 16/16
