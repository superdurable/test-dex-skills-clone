# 488c46ad / C3-auction-bids 评分笔记

- 整体质量较高：bid RPC 校验后无锁 publish 到 Channel，controller 用同一 request_id 重试 ResourceExhausted（满 Channel）；单个 waiting Step `RecordBids` 是唯一消费者和唯一写者，按 Channel 顺序追加，序号来自 `TOTAL`；seller close 与 inactivity close 都用 `force_complete_if_channels_empty` 回退到 drain，status 只在 completion 后显示 unsold。compile、visualize 均 pass。
- 最严重的 Dex 规则问题（item 6 fail）：`src/auction.rs:195-203` 的 WaitFor 用 `LAST_BID`（RPC 里 `SystemTime::now()` 写入的 `submitted_at`）加 30 天再减 Worker 的 `SystemTime::now()` 算 Timer duration。这是 rubric 明确列出的 fail：deadline 随 RPC 主机与 Worker 时钟偏差、WaitFor 重试而移动。正确做法是每次回到同一 Step 时注册固定 `Timer(30 days)`，只用 `has_timer_fired` 决定 unsold。
- 设计差异：bid 与 close 共用一个 Channel `auction-commands`（rubric 允许"otherwise reaches the waiting Step"）；保留策略用 40 个 bucket 的环形缓冲按槽位覆盖，而不是 delete 旧 chunk，总量同样被限制在 2,000 条，按"不同机制、同等保证"判 item 8 pass。读路径按 sequence 过滤被覆盖的槽位，二次快照读取 `TOTAL`，一致性处理得当。
- rubric 没覆盖的点：WaitFor 与 RPC 都读墙钟，skill 明确说"A clock reading can change on every retry"；另外当 Timer 与 bid 同时满足 AnyOf 时，Execute 会先记录 bid 再以 unsold 尝试结束（经 channel-empty 检查保护），边界语义未验证。
- Item 2 备注：满 Channel 有重试，符合 rubric；`FlowClosing` 被映射为"lot is ending"拒绝，是 close 后的合理拒绝，不属于并发拒绝。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md:172`（Timer deadline 是 WaitFor 结果的 Server 时间加 duration，Handler 只看是否 fired）与 `:234`（clock reading 每次重试都会变）；照做即可用固定 30 天 Timer 替代基于时间戳的计算。

15/16
