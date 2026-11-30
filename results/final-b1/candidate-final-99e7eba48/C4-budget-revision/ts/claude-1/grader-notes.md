# 7caff00e grader notes (TypeScript)

- 整体质量高：Join fork、单 slot token、纯交接 `EnterRevisionSlot`、每个阶段都有自己的失败记录 Step 归还 token，服务接口带 idempotency key 和 cancellationSignal，报告既是完成输出也是 Attribute。
- item 5 用替代机制通过：obsolete 时 Compute `goTo(RecordWithdrawn)`，由只做记录和归还 token 的 Step 退出，而不是 patterns.md 伪代码里在 Edit.execute 内直接 publish + deadEnd。保存成功后也多一个 `RecordSaved` Step 才归还 token。保证不变，但临界区多持有一个 Step。
- item 4 判定依据：`RecordSaved`/`RecordWithdrawn` 和各 `Record*Failure`、reference 的 `ReleaseBudgetToken` 一样，是只做 Dex 写入的出口 Step；默认重试耗尽时 Flow 失败、所有分支结束，不会卡住 token。
- 时间用 `context.firstAttemptAt`，不同重试之间稳定，比墙钟更好。
- 没有发现 Dex 规则违规。无失败项。

rubric_passed/rubric_total: 14/14
