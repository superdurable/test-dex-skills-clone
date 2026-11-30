# 0a713a26 / C18-translation-accounts 评分笔记

- 总体：实现完整、能编译、visualize 无 error。设计和参考答案不同：等待队列（Ticket 引用）和运行槽位放在 account 的 `intake` Attribute 里，全部在同一把锁下（AdmitSubmission、ReleaseSlot、CloseIntake）；translation 是由 account Step 经 Client 启动的顶层 Flow；submission Flow 用 durable Timer 自循环退避，没有次数上限。25 并发和 500 等待都是精确的硬上限，vendor key 用 submission number，去重也做得很细。
- 最严重的 Dex 规则问题：account Flow 永远不结束。`AwaitOffers` 和 drain 完成后的 `ReleaseSlot` 都返回 `dead_end`（src/account.rs:218-220, 478-488），关闭只是把 intake 置为 Closed，run 一直 Running，不满足「then it shuts down」。skills `step.md` 写明 Dex 不会因为没有活跃 Step 就关闭 Flow，最后一个分支应该用完成类 decision 结束。因此第 4 项不通过。
- 连带风险：account 是全年常驻的 run，每份文档都会增加 LaunchTranslation、RecordAssignment、ObserveTranslation（每 120s 轮询一次）、ReleaseSlot 的执行和 RPC 记录，会持续消耗 per-run storage（server.md 的 limits）。
- 启动 account 用的是默认 IdReusePolicy（即 Disallow）和固定的 request_id `vendor-account-N`（submission.rs:179-186）。account run 一旦失败或被 stop 就无法再启动，submission 会以 AccountUnavailable 无限重试。正常路径不会走到这里，所以第 7 项仍判通过。
- close 时还在等待的 Ticket 被「parked」留在 Attribute 里，只有后来有新的 offer 才会恢复处理。没有新文档时，这些文档会一直等着（不会丢，但不会自动继续）。参考答案会把它们重新提交，从而自动重开。
- 跨 Flow 交互比较频繁：每份文档在 account、submission、translation 之间有 ADMIT、ASSIGN、REPORT 三次 RPC，另外还用 Client 读对方的 Attribute。skills flow.md 的检查表建议对这种频繁交换做合并或移动决策点。rubric 没有覆盖这一点。
- rubric 没覆盖的优点：translation 的 stop 和 retry 带 run 身份校验；同一 translation number 的并发 retry 最多启动一个 vendor job；offer RPC 用稳定的 request_id 去重。
- 能避免失败的 skills 指引：patterns.md「Long-lived parent」（close 后 worker 用 graceful completion 或 Wake Channel 结束，最后一个分支结束时 Flow 完成，被拒的请求交给新的 parent run），step.md 第 91 行（用完成类 decision 结束最后一个分支）。

rubric: 8/9
