# C18 评分说明（run 2de28c71）

- 整体：设计基本照搬 skill 的 Long-lived parent 模式：每账户一个 `AccountFlow`、25 个 `TakeDocument` worker、`offerDocument`/`closeIntake`/take 共用 `intakeClosed` 锁、`GracefulCompletion.requested()` 让空闲 worker 结束、关闭后排队文档通过 `ReturnDocument` 交回 `SubmissionFlow` 再投递。业务行为 9 项全部满足。compile 通过，但 `dexcli visualize` 对 `TranslationFlow`、`AccountFlow` 报 12 个 error。
- 最严重的 Dex 规则问题：翻译用 Client 启成顶层 Flow，再由 `AwaitTranslation`（`src/translation.ts:84-91`）每 10 秒跨 Flow `describeFlow` 轮询，可持续数小时且没有上限。这违反 SKILL.md "Flow boundaries"（不要在每次 poll 时做跨 Flow 调用，每次调用都写入双方 history），也违反 patterns.md 的 "Bound the loop"。改用 SubFlow 等待即可避免。
- visualize 失败的原因：模块级 `let client` + `setClient`（`translation.ts:16-17`），Step 里还把 Flow 实例当参数传给 `client.startFlow`/`invokeRPCWithOptions`（77, 67, 133）。typescript.md 要求通过构造函数注入 holder。
- `SubmissionFlow` 用固定 10 秒 Timer 循环重投（146-149），不退避，也不设上限。500 个满队列的提交会每 10 秒打一次 RPC，history 无限增长。rubric 只要求持久，所以判 pass；skill 的 Loop 规则（Bound the loop）没有遵守。
- 第 7 项：重开账户时不带文档作为 start input，而是启动后等 Timer 再 offer。文档一直留在提交 Flow 里，不丢失的保证相同，判 pass。
- 提交号由调用方提供（`doc.number`），不是系统生成；README 自己也承认没有验证不丢失的保证，默认 Step retry 预算可能耗尽。
- rubric 没覆盖的：跨 Flow 轮询的成本、visualize 失败、提交状态在翻译结束后一直停在 `translating`（160），以及 `retryTranslation` 只抛错没有实现（controller.ts:24）。
- 好的方面：`TakeDocument` 在锁内决定开始还是退回，计数器只在两个 Step 里加锁修改，vendor idempotency key 取自文档号，RPC 用 requestId 去重。

rubric_passed/rubric_total = 9/9
