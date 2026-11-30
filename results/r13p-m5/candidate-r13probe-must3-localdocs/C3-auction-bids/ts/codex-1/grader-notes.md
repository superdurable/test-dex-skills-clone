# ce18bcc0 / C3-auction-bids 评分笔记

- 总体：实现完整且工程化程度高。单一 FIFO Channel `auction-commands` 承载出价和卖家结束，唯一的等待 Step `ApplyAuctionCommands` 负责消费、编号、写入；RPC 无锁、先校验再 publish；controller 用 `startFlow`（`ignoreAlreadyStarted`）、`invokeRPCWithOptions`、`getAttributes`、`describeFlow`/`waitForFlow`；保留上限 2,000、分页 50 条、游标过旧返回空页都正确。编译通过；harness 的 visualize 结果是 `error` 且 `visualizeFiles` 为空，记为 skipped；agent 自己生成的 `.local/auction.fdg.json` 显示 `valid: true`、无 diagnostics。
- 最严重的 Dex 规则问题（item 6）：空闲 Timer 不是每次回到 Step 时重新注册一个固定 30 天的 Timer，而是在 WaitFor 里用 `lastActivityAt + 30d - Date.now()` 算出时长（`src/auction.ts:151-153`），Execute 里又用 `submittedAt >= deadline` 的时钟比较来决定流拍（`:177-181`）。这样流拍由 Worker 和 RPC 的时钟决定，而不是由 `hasTimerFired` 决定，在时钟边界上还会丢掉已经告诉调用方 `queued` 的出价。
- item 5 失败：卖家结束时直接 `forceComplete`（`:191`），没有用 `forceCompleteIfChannelsEmpty` 排空，也没有回到等待 Step；同一批次里排在 close 后面的出价，以及结束请求之后、完成之前 publish 的出价，都会被丢弃（controller 最后把它们报成 "The auction has ended."）。讽刺的是，Timer 路径用了 `forceCompleteIfChannelsEmpty`，close 路径却没有用。
- item 7/8 按等价布局判通过：每个出价占一个 AttributeMap 实例（相当于 chunk 大小为 1），追加时只写新 key，只加载将被淘汰的 key；用 `lastSequence` 推出最旧保留序号，相当于 oldest-kept 字段。
- rubric 没覆盖的：好的方面有 `bid-receipts` 按 requestId 去重，以及有界的回执表；还有对 RESOURCE_EXHAUSTED 的退避。不好的方面：RPC 返回 `queued` 之后出价仍可能被丢弃，这和「只要回复 queued，出价就不会丢」的直觉不符；状态 Attribute 里没有 open/ended 字段，只靠 run status。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns/polling-and-timers.md` 的 Idle Timer with Resolution（AnyOf(Replies, Resolutions, Timer)，每次回到 Step 都注册新 Timer，Timer 触发就动作），以及第 243 行「every closing Step completes with ForceCompleteIfChannelsEmpty on the reply Channel」；SKILL.md 第 172 行明确说处理代码只看 Timer 是否触发。
- 14/16
