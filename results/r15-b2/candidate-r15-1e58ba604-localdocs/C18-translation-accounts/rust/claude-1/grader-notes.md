# C18-translation-accounts / 524b628c 评分说明

- 整体质量：设计较完整。`TranslationJobFlow` 是顶层 Flow（Flow ID = 翻译号），由 `SubmissionFlow` 先启动，再等账户 slot 通过 `BeginTranslation` RPC 放行；`AccountFlow` 用 25 个固定 slot、per-document `AttributeMap` 做准入和去重；vendor 调用有 7 h method timeout、15 s 后台 heartbeat、取消检查、有界重试和 6.5 h client timeout。compile 通过。
- 最严重的问题（item 4）：close 时退回的文档用新的 `delivery_id`（`<T>-return-<run>`，`src/account.rs:291`）重新提交，但它的 `TranslationJobFlow` 只认原来的 `delivery_id`（`src/job.rs:89`）。重开后的 run 放行时，job 不认这次放行，一直循环等待；slot 的 `AwaitTranslation` 也一直轮询。结果是：这份文档永远不会被翻译，一个 slot 永久丢失，而且这个 run 之后再也关不掉。
- 这类问题 rubric 只放在 item 4，没有单独检查“退回的文档在下一个 run 里真的被翻译”。item 7 只检查新文档，所以给了 pass。
- `dexcli visualize` 失败：`ReturnDelivery` 的 Execute 把 Dex decision 藏在 helper `release_slot` 里（`src/account.rs:289`，`hidden_dex_decision`）。rubric 不评这一点，但它违反 FDG 的可视化规则。
- 偏离 skill 的地方（没扣分）：等待数量是对 `DOCUMENTS` AttributeMap 计数得来的，没有直接读 Channel size（skill `parallel.md:182`：“The admission RPC checks the Channel size... Do not keep a separate waiting counter”）。按 key 写入，并在 `INTAKE_CLOSED` lock 下串行，所以不会漂移；但每次 offer 都要加载整个 map。
- `AwaitTranslation` 用 30 s 长轮询加 `go_to(self)` 来等 job 结束。这是持久的，但一次 6 h 的翻译会产生几百次 Step execution；用 SubFlow，或者用 job 结束时的 Attribute-match wait，会更省。
- 提交重试用 Timer 自循环，没有用 Step retry policy。效果同样持久，但 history 会无限增长。
- vendor 调用是同步的 `ureq`，放在后台线程里。被取消后，这个线程仍会继续阻塞，直到 client timeout；已设置 6.5 h 的 client timeout，可以接受。
- 本可避免 item 4 的 skill 指导：skill 的 parallel-subflows long-lived parent 模式规定，退回的文档要能被下一个 run 完整处理。如果放行的身份用稳定的业务号（翻译号），不用每次 offer 都变的 `delivery_id`，或者退回时沿用原来的 `delivery_id`，就不会卡死。
- services 日志：applied 575 次，没有重复应用，也没有一个业务键用多个 reference 的情况。

9/10
