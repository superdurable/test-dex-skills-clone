# 8aef7c0a / C18-translation-accounts 评分笔记

- 整体质量高：几乎逐条实现了 skill 的 Long-lived parent 模式（25 个 slot、`AnyOf(forOne, GracefulCompletion.requested())`、关闭后 `ReturnDocument` 用稳定 ID 交还、admission 与 close 共用 `intake` lock、等待数直接读 Channel size）。翻译是 top-level `TranslationFlow`，ID 来自 submission，天然避开 SubFlow ID 复用问题。
- 最严重的 Dex 规则问题：`TranslationFlow` 没有 Flow timeout，48 小时上限靠 `AwaitVendorResult` 里的轮询计数（translation-flow.ts:118）；flow.md "Child jobs with their own identity" 要求每个 child 用自己的 Flow timeout，不用 Flow 内的 Timer Step。
- rubric 未覆盖的缺陷：`retryTranslation` 复用同一个 translation Flow ID（`ALLOW_IF_PREVIOUS_FAILED`），vendor idempotency key 又是 `context.flowId`，重试会拿回同一个已失败的 vendor job；flow.md 要求每次业务尝试用自己的 child Flow ID。
- rubric 未覆盖的缺陷：hand-back 后文档进入新的 `submission-<id>-round-N` Flow，客户原 submission 号查到的仍是 "accepted"，`getSubmissionStatus` 要调用方自己知道 round。
- rubric 未覆盖：`Runtime.bind()` 在构造后注入 Client（runtime.ts:14），与 skill "Client injected through the Flow constructor" 不一致；可通过先建 Client 再建 Flow 避免。
- rubric 未覆盖：`AwaitTranslation` 每 15 秒轮询 `describeFlow`，长期运行的 account Flow 历史会随小时级翻译持续增长；skill 的 child report RPC + Channel 变体可减少空轮询。
- 客观结果：compile pass；visualize fail（`GracefulCompletion.requested()` 被判 dynamic_wait_condition，`context.channelSize(waitingDocuments)` 被判 dynamic_resource_access），属于 analyzer 与该写法不兼容，不影响 rubric。
- 好的方面（rubric 未奖励）：`StartTranslation` 遇到他人占用的 translation 号就释放 slot、不等待也不计数，符合 skill 的 identity 规则；所有 start 都有稳定 requestId + `ignoreAlreadyStarted`。

9/9
