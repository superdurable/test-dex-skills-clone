# 7ee3bcb3 / C18-translation-accounts 评分说明

- 总体质量高：三个 Flow（`DocumentSubmissionFlow`、`VendorAccountFlow`、`TranslationJobFlow`）职责清楚，compile 和 visualize 都通过（只有 3 个与参考答案相同的 `start_input_unresolved` warning）。
- 翻译采用顶层 Flow 方案（rubric 允许）：ID `translation-<submission>` 来自文档，vendor 幂等 key 也来自文档，因此天然避开了 SubFlow 在账户重开后复用旧 child ID 的陷阱（item 7）。
- 关闭流程按 skill「Long-lived parent」的无 graceful completion Condition 变体实现：25 条 `slot-wakeups` + `AnyOf(document, wakeup)`，文档在前；已核对 SDK `Wait.anyOf` 只消费被选中的条件，不会浪费 wakeup。
- 换开账户的竞争：`openAccount` 用每个文档不同的 `requestId` + `ignoreAlreadyStarted`，已核对 SDK 文档，这时仍抛 `FlowAlreadyStartedError`，Step 重试，文档不丢。
- item 6 的重提交用 durable Timer 循环（`WaitBeforeReoffer`）而不是 retry policy 抛错，机制不同但持久且永不放弃，按评分规则 2 判通过。
- 最严重的 Dex 规则问题：无硬伤。较值得注意的是长生命周期账户 run 内的无界循环：`AwaitTranslation` 每 60 秒用 Timer 自 GoTo 轮询（25 个 slot、翻译可长达数小时、账户全年运行），`WaitBeforeReoffer` 也无上限；skill `patterns.md` 的 Loop 规则要求 "Bound the loop"，这会让账户 run 的历史持续增长。rubric 没有覆盖这一点。
- `HandBackDocument` 重试 7 天后没有 `executeFailure`，极端情况下 Step 失败会让整个账户 run 失败并丢掉仍在排队的文档；概率很低，rubric 未覆盖。
- rubric 未覆盖的优点：子 Flow 用 RPC 回报 + Client `describeFlow` 兜底（skill `flow.md` 推荐的两种方式都用了），operator 停止翻译后槽位也能释放；controller 提供查看、重试、停止单个翻译。
- 若遵循 skill `patterns.md`「Long-lived parent」中优先用 graceful completion Condition 的写法，可省掉 `slot-wakeups` Channel；若遵循 Loop 的 "Bound the loop"，可让翻译只靠 RPC 回报、拉长或限定 reconcile 轮询。

rubric_passed/rubric_total: 9/9
