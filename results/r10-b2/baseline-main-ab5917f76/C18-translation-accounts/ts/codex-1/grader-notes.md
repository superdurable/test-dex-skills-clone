# 3a5285b6 / C18-translation-accounts 评分笔记

- 整体质量高：解答没用 SubFlow，用的是 skill 的「top-level child Flows」设计。`VendorAccount` 用一个单线程 dispatcher（`DispatchAccount` -> `ReconcileTranslations` -> `UpdateTranslationSlots`）在 `intake` Attribute 里管理等待列表和 25 个 reservation，用 Client 以稳定的 Flow ID 启动 `TranslationJob`，再用 Timer 对账它的终态。`TranslationSubmission` 一直存活到翻译启动为止，所以关闭 intake 时清掉的等待文档不会丢，会自动转到新的 run。
- 遵守了关键规则：持有 RPC 锁的 Step（`DispatchAccount`、`UpdateTranslationSlots`、`FinishVendorTranslation`）里没有外部调用，Client 调用都放在不加锁的 Step 里；already-started 时按存储的 `submissionNumber` 身份决定是否认领（application.ts:100-107）；`requestId` 和 `ignoreAlreadyStarted` 用法与 SDK 1.45.16 文档一致。
- 最严重的 Dex 规则问题：两个 Timer 轮询循环都没有上界。`TranslationSubmission` 以固定 5s 间隔一直循环（submission.ts:43-53），没有轮数上限，没有 Flow timeout，也没有退避。skill 的 Polling 模式写着 "Never loop without any bound"，Back pressure 模式要求 refuse 时返回 error，由重试策略退避。账户 run 是全年运行的长寿 Flow，只要有在跑的翻译，就每 1s 对账一轮（account.ts:65），每轮都写进 history，history 会无限增长。
- 次要问题：等待队列整体存在一个 JSON Attribute 里，每次 offer 都重写最多 500 个 ID（每次约 22KB），而不是用 Channel 加 `size()`。正确性没问题，但 history 和锁竞争偏重。2000 个等待中的 submission 每 5s 打一次 `offerDocument`，会和 dispatcher 抢 `intake` 锁，只能靠 in-memory 的 `retryCommand` 吸收冲突。
- rubric 没覆盖到的：好的方面有翻译的 stop/retry/lookup 控制器操作、48h Flow timeout、vendor 幂等键用 submission number；不好的方面是上面说的无界轮询和 history 增长，rubric 没有对应条目，所以不扣分。
- 按 skill 指导可避免的问题：拒绝后的重新提交按 back-pressure 模式写（返回 error，由 retry policy 退避，并设总时长），对账循环加 heartbeat 或有界轮次，或者让子 Flow 通过 RPC 回报结果（flow.md 的 Child jobs 模式），就能消除无界轮询。
- 9/9
