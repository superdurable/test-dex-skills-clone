# 51d68b24 / C3-auction-bids 评分笔记

- 整体质量高：RPC 只校验并 publish，不加锁；单个 FIFO Channel `auction-actions` 同时承载出价和卖家结束，`AwaitAuctionAction` 是唯一消费者，`RecordAuctionActions` 是唯一写者；50 条一个 chunk 的 AttributeMap，精确保留最新 2,000 条并删除空 chunk 和对应 receipt；分页、状态、receipt 都通过 Client 读取。
- 客观检查：job.json 记录 compile=fail（备注为 venv Python 3.13.14）。我在 scratchpad 副本中用 Python 3.12 和其锁定的 `dex-python-sdk==1.45.17` 导入 controller 并构造 `Registry` 成功，`.local/verify.log` 也显示本地端到端跑通，所以这个 fail 很可能是 harness 环境问题；visualize 为 skipped。
- 最严重的 Dex 规则问题：卖家结束用 `force_complete`（auction.py:181），不是 `ForceCompleteIfChannelsEmpty`。同一批里 close 之后的出价（auction.py:153 `break`）和仍在 Channel 里排队的出价会被丢弃，而 `submit_bid` 当时没有返回 refusal。controller 事后经 receipt 把这类出价报告为 refused，算是对调用方有交代，但 RPC 已接收的消息被丢掉，违反 skill 规则。
- 对应的 skill 指引：`references/core/patterns/polling-and-timers.md` 的 Idle Timer with Resolution 规定，每个关闭 Step 都对 reply Channel 用 ForceCompleteIfChannelsEmpty，fallback 回到等待 Step；照做就能避免第 5 项失败。
- 第 6 项判为 pass：Timer 时长由 `Ledger.deadline - datetime.now()` 在 WaitFor 中算出（auction.py:108-113），每批出价把 deadline 重设为 accepted_at+30 天。skills 明确允许用存储的时间戳算剩余窗口（polling-and-timers.md:203），而且 deadline 不会被推错；但用 fresh `Timer(30d)` 更简单，也能用 SkipTimer 测试。
- RPC 在 deadline 过后按时钟拒绝出价（auction.py:223），这是 skills SKILL.md:172 认可的 admission 检查，不决定 unsold 结束（仍由 `has_timer_fired` 决定）。
- rubric 没覆盖的优点：用 ticket 作 receipt，controller 带 request_id 重试，遇到 RESOURCE_EXHAUSTED 退避，结果不确定时返回 unconfirmed；记录最高出价；用 exclusive sequence cursor 保证分页稳定。
- rubric 没覆盖的缺点：设计偏复杂（receipt 的启发式判断、`AwaitAuctionAction(True)` 分支），README 自己重新定义了 accepted（以记录为准，而不是 RPC 成功），这与需求的常见理解不同；卖家结束后 RPC 仍可能先 publish 成功、之后才被告知 refused。
- 第 16 项：只有一个 Channel（出价和结束合用），所有 persistence 都已声明，按等价设计判为 pass。

15/16
