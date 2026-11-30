# 0e6db1a8 / C18-translation-accounts 评分笔记

- 总体质量高：三个 Flow（`TranslationFlow` 顶层子 Flow、`VendorAccountFlow` 长生命周期账户、`DocumentSubmissionFlow` 提交）职责清晰；25 个 `TakeDocument` 槽位 + Channel 500 上限 + 同锁关闭 + 文档交还均正确；compile 通过。
- 关闭流程设计完整：`closeIntake` 与 `offerDocument` 共用 `intake-closed` 锁；空闲槽位用 `Wait.anyOf(waiting.forOne(), GracefulCompletion.requested())` 结束，忙碌槽位回来后通过 `ReturnDocument` 把剩余文档交还为新的提交 Flow，`CloseIntake` 的 `gracefulComplete` 让 run 在所有槽位结束后完成。
- visualize 失败：`dynamic_wait_condition` 指向 `GracefulCompletion.requested()`（account-flow.ts:69）。该 API 在 SDK 1.45.6 起已发布（wait.d.ts 文档示例正是此写法），属于分析器不支持，不是 Dex 规则违规；但 FDG 图无法生成。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`AwaitTranslation` 每 60 s 用 Timer + `describeFlow` 轮询子 Flow 并 `goTo` 自身（account-flow.ts:155-179），25 槽位 × 数小时翻译会让长生命周期账户 Flow 的历史快速增长（README 也承认未归档）。SKILL.md 的 child-jobs 规则允许"report through RPC, or poll"，这里两者兼用，可接受，但调大间隔或只靠报告 + 少量对账更好。
- 小问题：迟到的 `translation-ended` 报告若槽位已靠对账离开，会滞留在 ChannelMap 实例中；被交还的文档沿用原 `submissionNumber`，`getSubmission(SUB-x)` 仍显示 accepted，客户视角略有误导（文档本身未丢）。
- rubric 未覆盖的优点：已启动冲突时按存储的业务身份（submissionNumber + attempt）认领，否则记录 rejected（遵循 SKILL.md 顶层子 Flow 规则）；操作员 retry/stop/lookup 翻译均有实现；外部调用不在 RPC 共享锁内（遵循 "No external call under a lock that an RPC takes"）。
- package.json 依赖范围 `typescript ^7.0.2`、`@types/node ^26` 较激进，但锁定的 `@superdurable/dex` 为 1.45.16，compile 通过。
- 无 rubric 失败项，无需引用 skill 来避免失败。

9/9
