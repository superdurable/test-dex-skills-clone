# 99f936ce / C3-auction-bids 评分说明

- 总体：质量较高。`AuctionLotFlow` 由单个 Step `AcceptBids` 组成：bid 和 end 都无锁 publish 到同一个 Channel `lot-commands`，由 `AcceptBids` 独占消费，按 Channel 顺序分配 seq；每轮都注册新的 30 天 Timer；收尾用 `force_complete_if_channels_empty` 排空队列；数据按 50 条分页存进 AttributeMap，只保留最新 41 页；Client 直接读 Attribute 实现分页。compile 通过。
- 最严重的 Dex 规则问题（item 7 失败）：`src/flow.rs:189` 用 `execute_load_attribute_map(&BID_PAGES)` 加载了整个 map，每处理一次 bid 都要读入约 41 个 chunk（约 2,050 条 bid），append 并不是只加载当前 chunk。skill `references/core/step.md:183` 和 `attribute.md:32` 写明 "Select exact instances when the keys are known. Select the whole map only to enumerate it."。按参考答案的做法，用一个固定的 `current` 实例配合 `execute_load_attribute_map_instance(BID_PAGES.load("current"))` 就能避免。
- objective：`dexcli visualize` 失败，在 `src/flow.rs:220` 和 `:273` 报 `dynamic_step_target`，原因是 fallback movement 通过闭包 `again()` 构造，分析器无法静态解析。按 `fdg-authoring.md` 的要求直接内联写 `StepMovement::to(&AcceptBids, input)` 即可。rubric 不对这一项计分。
- rubric 漏掉的问题：inactivity close（`:215-221`）会先把状态写成 `UnsoldNoBids`。如果这时有 bid 进来，它会被排空并记录，但 lot 仍然以 unsold 结束，和“每个新 bid 重新计时 30 天”的业务要求不一致。按 item 5 和 item 10 的规定只记 note，不计分。
- 记录（item 2）：Channel 满了（`limits.maxChannelMessages`）的情况没有单独重试，`is_transient` 只覆盖 Service、RpcLockConflict 和 RequestTimeout。按 rubric 仍算通过。
- 优点（rubric 没有覆盖）：timer 和消息同时就绪时，先用 `COMMANDS.size` 检查，有消息就回到等待，符合 "only the winning Condition consumes"；end 和 bid 共用一个 Channel，天然保留了“end 之前接受的 bid”这层顺序；controller 每次 bid 用独立的 request ID，重试时沿用同一个。
- 一点小问题：`list_bids` 分两次调用 `get_attributes` 读 state 和 chunk，中间如果 chunk 被删，可能返回不满 50 条的页。

rubric_passed/rubric_total: 15/16
