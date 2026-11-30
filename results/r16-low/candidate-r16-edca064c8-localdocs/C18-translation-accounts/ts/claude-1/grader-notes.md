# 6aa9c619 / C18-translation-accounts 评分笔记

- 总体：设计完整正确。`SubmissionFlow` 用 Timer 循环持久重投；`VendorAccountFlow` 有 25 个固定 slot、500 上限的 `requests` Channel，admit 和 close 两个 RPC 共用 `intake-closed` 锁；`TranslationFlow` 是顶层 Flow，ID 为 `T-<id>`。vendor reference 用 `translation-<submission number>`，日志 157 次调用，没有重复 apply。
- objective：compile pass。visualize 的原始结果是 `error`，`visualizeFiles` 为空，这里记为 fail，没有重跑。
- 最值得注意的设计问题（未计分）：`TrackTranslation` 在一个全年运行的 account run 里，每个 slot 每 15s 用 Timer 加 `describeFlow` 轮询一次 translation 状态。每天会产生约 14 万次 Step execution，long-lived history 和跨 Flow 调用成本都很高。改用 SubFlow 等待（reference 的做法）或 Attribute match 是事件驱动的，没有这个代价。slot 释放还要多等最多 15s。
- 未计分的边角问题：`OpenIntake` 不持锁就写 `intake-closed=false`（account-flow.ts:34）。如果 close RPC 在第一个 Step 之前到达，close 标志会被覆盖：之后 admit 仍会接受文档，worker 也会继续开始翻译，直到 graceful completion 生效。reference 第 6 条调整说明了要持锁并保留这个 close。
- 未计分：`SubmissionFlow` 被拒绝后无限 self-goTo，每 30-60s 一轮；长期被拒的文档会累积大量 history。rubric 允许无上限的持久重试。
- 未计分：`TrackTranslation` 按 claim 的 run ID 判断 slot 是否还占着。运维通过 reset 或 retry 重跑某个 translation 后，slot 会提前释放，这个 translation 不再计入 25 的上限。按 rubric 的 run ties 规则不计分。
- 未计分：`ACCOUNTS` 可以通过环境变量覆盖。如果改了列表，路由会变，这和「同一 customer 永远去同一 account」冲突。
- rubric 没覆盖到的好点：ReturnRequest 和 StartTranslation 都用了稳定的 `requestId` 加 `ignoreAlreadyStarted`，重复 start 是幂等的；fetch 同时传了 `cancellationSignal` 和 7h 超时。
- rubric 没覆盖到的风险：polling 频率造成的 history 和成本增长（见上）。
- skill 对应：如果遵循 core 建模里的 Flow boundary 规则（Flow 之间不要在频繁事件上调用对方，比如每次 poll），就会改用 SubFlow 或事件驱动的等待。对 close 竞态，遵循「每个协作的 writer 都用同一把锁」的规则（persistence lock 文档）可以避免。

rubric_passed/rubric_total = 10/10
