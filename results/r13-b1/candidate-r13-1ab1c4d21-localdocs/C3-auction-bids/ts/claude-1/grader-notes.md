# 7427cc85 / C3-auction-bids 评分说明

- 总体质量高：placeBid 无锁校验后 publish；单个 CollectBids 用 `AnyOf(bids.atLeast(1), end.forOne(), Timer 30d)` 循环记录，50 条一块写入 `lot-chunks` AttributeMap，tail 用单例 Attribute 充当 current chunk，超过 40 块删除最旧块；结束时用 `forceCompleteIfChannelsEmpty` 加 DrainBids 排空；controller 全部通过 Client 读写。
- 客观结果：typecheck 通过。job.json 的 visualize 为 error（项目里没装 typescript，分析器无法运行）；我在 scratchpad 副本上提供 typescript 5.9.3 后重跑 `dexcli visualize`，结果为 fail。
- 最严重的 Dex 规则问题：FDG 不可分析。`closeDecision()` 辅助函数把决策藏起来（`hidden_dex_decision`，auction-flow.ts:82/91/107）；CollectBids 通过构造函数注入的闭包 `drain` 拿到 DrainBids（`dynamic_class`），导致 DrainBids 被判 `unreachable_step`。Dex Web 的 Definition 图因此缺失关闭路径。
- rubric 没覆盖的问题：分页读取分两次 `getAttributes`（先 meta/tail，再 chunk），不在同一快照；在 2000 条保留边界附近，chunk 可能在两次读取之间被删，导致一页偶尔少几条。
- rubric 没覆盖的优点：RPC 在 `lot-status` 非 open 时拒绝新出价；controller 对 RESOURCE_EXHAUSTED 和 UNAVAILABLE 退避重试，不会因为并发把有效出价丢掉；`InitialAttribute` 在 start 时写入 open 状态，省掉了初始化 Step。
- 第 8 项：没有单独的 `oldestKeptChunk` 字段，最旧块由 `lot-meta.total` 推导（controller.ts:95）。推导结果确定，保证相同，判为通过。
- 第 3 项：DrainBids 也消费 bids Channel，但只在 CollectBids 离开后运行，两者从不同时活跃，顺序和单写者保证不变，判为通过。
- 本来能避免 visualize 失败的 skill 指导：execute 必须直接 return `goTo`/`forceCompleteIfChannelsEmpty` 等决策，不要包在辅助函数里；Step 之间用类或注册实例做目标（`goTo(DrainBids, ...)`），不要通过闭包注入 Step 对象；交付前在装好依赖的项目里跑一次 `dexcli visualize`。
- rubric_passed/rubric_total: 16/16
