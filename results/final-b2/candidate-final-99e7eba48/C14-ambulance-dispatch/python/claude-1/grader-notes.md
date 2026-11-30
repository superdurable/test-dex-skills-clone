# 6ec43b27 (Python) grader notes

- 整体质量高：定位用 first-win（同一 Step type `LookupLocation` x3 + `with_canceling_sibling_steps`），async Execute 被取消时会结束 provider 请求；失败路由 `ProviderGivenUp` 只结束本分支。
- 站点部分没有用 Join，而是五个 `RequestCrew` 发布到内部 Channel `crew-answers`，`AwaitTwoCrews` 等 `for_n(2)` 后按 Step type 取消其余请求。单轮场景下这和 partial join 等价，判为通过；但没走 skill 推荐的 Partial join（core/patterns.md:29）。
- 额外做了 `WithdrawUnusedRequests` 和取消时的 `withdraw_request`，以及人工定位、重试派车 RPC，超出要求但无害。
- 小问题：`LookupLocation` 里 `LOCATION.get()` 不加锁的"已有位置"检查是多余的；heartbeat timeout 1 分钟加 20 秒周期 heartbeat，属于 core/step.md:165 说的用 heartbeat 掩盖 provider 静默。
- 没有失败项。
- rubric 没覆盖：用 Channel 代替 Join 是否该算偏离 skill 路由。

10/10
