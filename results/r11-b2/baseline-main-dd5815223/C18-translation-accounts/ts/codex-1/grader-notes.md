# 0813415c / C18-translation-accounts 评分笔记

- 整体：编译和 visualize 都通过（2 个 start_input_unresolved warning）。路由、提交号、durable 重投、close 语义、reopen、可见性都实现得比较细，controller 也很完整。但账户限流的核心机制偏离了 Dex 模式。
- 最严重的 Dex 规则问题：`AccountIntakeFlow` 没有 worker Step 池，也没有等待 Channel，只用一个 `intake` Attribute 存 `waiting: string[]` 和 `running: string[]`（src/account-intake.ts:9-13,28）。每个 `SubmissionFlow` 用 Timer 每 2s 轮询 `checkDocumentOffer`/`offerDocument`，靠这种方式抢 slot（src/submission.ts:55,84-91）。这正是 rubric 第 2 项的失败情形「counter + Timer 重试」。它也违反 skill「Frequent concurrent appenders go through a Channel ... never have each RPC lock and rewrite a shared list」，以及 Long-lived parent 的「keep no separate waiting counter」。
- 后果：slot 在轮询间隙空闲。FIFO 队头（`waiting[0]`）的 submission Flow 一旦被停止或延迟，整个账户卡死。已授予 slot 的 submission Flow 被停止时，slot 永久泄漏，账户 run 也永远结束不了（rubric 没有直接考查这一点）。最多 500 个 submission Flow 每 2s 发一次跨 Flow RPC，开销也大。
- 第 3 项：500 上限检查的是会漂移的 Attribute 列表，不是 Channel size，所以判失败。
- rubric 没考查到的好的方面：`checkDocumentOffer` 用 snapshot RPC 先读，减少锁竞争；releaseSlot 指定授予 slot 的 run ID；close 时被清出的文档仍由 submission Flow 持有并自动重投，不会丢；translation 有 stop 和 retry，还做了 owner 校验。
- rubric 没考查到的不足：model.ts 里的 `retryLock` 是 Step 内的内存重试，只用于 lock conflict，影响不大。account Flow 被清空后的 waiting 数不包含被拒或被清出的文档，运维看到的「等待中」偏小。
- 按 skill 的「At most N jobs run at once per owner」决策行和 Long-lived parent 模式做（N 个 worker Step 用 ForOne 取 Channel，admission RPC 检查 Channel size，close 与取件共用一把锁），第 2、3 项的失败都能避免。

7/9
