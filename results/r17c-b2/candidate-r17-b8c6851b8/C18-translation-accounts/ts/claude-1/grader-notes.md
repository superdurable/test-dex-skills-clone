# e263bb3a / C18-translation-accounts 评分笔记

- 整体质量较高：3 个 Flow 分工清楚，TranslationFlow 是顶层 Flow（ID = 提交号），账户 Flow 用 25 个固定 Take 槽位，admit RPC 在 `admissionLock` 下做 500 上限检查，vendor 幂等键用提交号，Translate Step 的 method/heartbeat timeout 都是 7 h 并传入取消信号。typecheck 通过；`dexcli visualize` 在 job.json 里是 `error`，没有 visualizeFiles 和诊断码，这里按 fail 记，看起来更像 harness 侧的问题。
- 最严重的 Dex 规则问题（第 4 项）：关闭后 intake 实际上关不住。`admit` 一回 "closed"，`Offer` 就立刻调 `reopenAndAdmit`（submission-flow.ts:68），在同一个 run 里清掉 `intakeClosed` 并重新启动 Take（account-flow.ts:204-219）。全年持续有提交时，关闭几秒内就被撤销，"no new translation starts, running ones finish, then it shuts down" 做不到。
- 第 4 项的第二个问题：关闭时队列里还有文档的话，Release/Finalize 返回 deadEnd，run 永远不结束（account-flow.ts:146-147,161-164）。文档没丢，但要等该账户再来一个新文档才会处理，账户也不会 shut down。
- rubric 没覆盖到的优点：Take 被 `cancelingSteps` 取消时，已消费的消息会回到 Channel 前端（skills channel.md 有规定），所以取消空闲 worker 不丢文档；admit 用 lock conflict 重试和固定 requestId 处理结果不明的调用。
- rubric 没覆盖到的缺点：Await 每 10 s 用 Timer 轮询 `describeFlow`。每个最长 6 h 的翻译要轮询约 2000 次，全年运行的账户 Flow 历史增长很快；SubFlow 等待或子 Flow 完成后回调会更合适。Submission 的 Offer/Pause 是固定 20 s 的无限循环，没有退避，长时间拒绝时历史也会膨胀。
- `forceComplete` 前用的是 size 检查，不是 skills 推荐的 ForceCompleteIfChannelsEmpty。这里所有发布都和 stateLock 串行，目前安全，但比较脆弱。
- `@superdurable/dex` 的版本写的是 `latest`，没有固定版本。
- 能避免第 4 项失败的 skill 指引：parallel-subflows long-lived parent 的关闭写法，即关闭标志 + 每个 worker 一条关闭通知（`AnyOf(document, notice)`），waiting 文档交回新的提交 Flow，run 在所有 worker 结束后结束；"A document sent after that opens it again" 只在 run 已结束后通过新 run 实现，不要在关闭中的 run 里撤销关闭。
- 9/10
