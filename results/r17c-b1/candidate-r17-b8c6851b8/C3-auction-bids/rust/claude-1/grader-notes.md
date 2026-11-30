# C3-auction-bids / run 18779276 评分笔记

- 总体：编译和 `dexcli visualize` 都通过。出价 RPC 只做校验和无锁 publish，单个 `CollectBids` Step 是 Channel 唯一消费者，按 `lot-bid-count` 编号，按 50 条分块写入 AttributeMap，并做 2,000 条保留删除；controller 用 Client 完成启动、出价、结束、分页读和状态读。整体结构清楚。
- 最严重的 Dex 规则问题：run 永远不会结束。`END_AUCTION` 直接在锁下写 `lot-status`/`lot-end-note`（`src/flow.rs:138-147`），没有通过 Channel 通知等待 Step；`CollectBids` 每次都 `go_to(&CollectBids)`（`flow.rs:222`），结束后还会一直 `Wait::until(INCOMING_BIDS.at_least(1))`。卖家结束和流拍都只改 Attribute，run 永远停在 running。这也违反了 inbound event loop 规则：RPC 不应写等待 Step 读或锁的 Attribute。
- 第二个问题：`execute_load_attribute_map(&BID_CHUNKS)`（`flow.rs:160`）每次都加载整个 map（约 41 个 chunk），保留删除还依赖 `all_instance_keys` 枚举 key，所以每次追加都要传输和解码约 2,000 条出价。
- 评分标准没覆盖的点：(1) 第 5 项能通过，只是因为 run 永不结束，所以没有关闭时丢出价的竞态；收尾不是靠 `ForceCompleteIfChannelsEmpty` 做的。(2) Timer 触发后 Step 只改状态，不消费 Channel；Timer 胜出后才 commit 的出价仍会记录，但状态停在 unsold（流拍），出价却被记下了（属于第 5 项的备注，不计分）。(3) controller 对 Service/超时错误最多重试 8 次后返回 Busy，Channel 满（`limits.maxChannelMessages`）时有效出价可能被拒，按评分标准只记为备注。(4) `flow.rs:180` 的注释说“消息先于 Timer 胜出”，这个前提没有依据。(5) 第 8 项没有单独记录最老保留 chunk 的字段，从计数推导，效果等价。
- 本可避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md` 的 Idle Timer with Resolution（结束 RPC 只 publish 到 resolution Channel，用 `Resolve`/`CloseInactive` Step 返回 `force_complete_if_channels_empty` 并 fallback 回等待 Step），能避免第 4 项失败；`references/core/attribute.md:33` 和 `references/rust/primitives.md:216`（map size 和 key 枚举需要整表加载，只加载确定的 instance）加上 sequentially chunked AttributeMap 模式（只加载 `current` chunk，用状态字段记录最老保留的 chunk），能避免第 7 项失败。

14/16
