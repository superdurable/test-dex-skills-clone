# C18 2c4f5402 评分备注

- 整体质量：较高。三个 Flow（`Translation`、`VendorAccount`、`Submission`）职责清楚；翻译是顶层 Flow，ID 为 `translation-<number>-<attempt>`，vendor 幂等键来自文档，重开的 account run 不会复用；关闭、提交和 offer 共用 `accountState` 锁，加锁的 Step 里不调用 Client，符合 `SKILL.md:275`。
- 最严重的问题（item 2）：单一 dispatcher 只在 `documents.size(context) > 1` 时再次唤醒自己（`account.ts:82`）。SDK 的 `delete` 会把 size 减一，所以只剩一个文档时不会唤醒。`wakeDispatcher` 在已有唤醒消息挂起时也不再发（`account.ts:32`）。两个 offer 都在 dispatcher 消费唤醒之前提交（比如 `OpenAccount` 之后，或 dispatcher 刚提交、新的 `waitFor` 还没注册）时，第二个文档会在有空闲槽位的情况下一直等，直到又来一个 offer 或某个 `ReleaseSlot`。翻译要几个小时时，它可能等几个小时。重复 offer 直接返回 accepted（`account.ts:204-206`）而不唤醒，所以文档自己的 submission 也解不开。
- 25 的上限本身成立。关闭时剩下的文档由各自的 Submission Flow（`currentSubmission`）保住，`TrackAdmission` 看到 run 结束后会重新 offer，属于不同机制、相同保证（item 4、item 7 通过）。
- 拒绝后用 WaitFor Timer 循环代替抛错让 Step retry，加上 `ExecuteFailure.proceedTo(RecoverOffer)`，永不放弃，可以接受（`SKILL.md:256` 对 "not ready" 推荐用循环）。
- rubric 没覆盖到的缺点：跨 Flow 轮询很重。每个运行中的翻译每 8 s 调一次 `describeFlow`（`WatchTranslation`），每个已接收的提交每 30 s 查一次（`TrackAdmission`）。几小时的翻译会累积数千次 Step 执行，违背 `SKILL.md:125`（Flow 之间每次调用都会给双方增加延迟和 history）。子 Flow 结束时用 RPC 回报父 Flow 更合适。`offerDocument` 每次都加载最多 500 条消息来查重。full 时的重试间隔固定约 10 s，没有退避。
- rubric 没计分的优点：controller 按翻译号查询、按 attempt 停止和重试，带过期请求保护；README 写清了假设和保留期。
- 怎样避免：按 `SKILL.md:264`（long-lived parent）用 N 个 worker Step，每个用 `ForOne` 取文档，就没有唤醒 Channel，也不会出现这个差一错误；按 `SKILL.md:263` 让子 Flow 用 RPC 回报，可以去掉 8 s 轮询。
- 客观检查：compile pass，visualize pass（3 个 Flow 文件，0 error）。

8/9
