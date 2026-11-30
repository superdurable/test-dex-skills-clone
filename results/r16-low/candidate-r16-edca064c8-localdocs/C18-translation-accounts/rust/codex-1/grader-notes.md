# 6ff57319 / C18-translation-accounts 评分说明

- 整体质量高：三个 Flow（`SubmissionFlow`、`VendorAccountFlow`、`TranslationFlow`）在同一 Registry；调用真实的 vendor 服务，services-summary 没有重复 apply，也没有一个业务键对应多个 reference。
- 设计与参考答案不同：account 是永久运行的 Flow（`StepList::empty()`），用一个 `ACCOUNT` Attribute 在同一把锁下保存 FIFO 的 waiting 列表和 active 预留；翻译作为 top-level Flow 由 Client 启动，再用 Timer 按 run ID 轮询（符合 skill 中 top-level child Flow 的 reconcile 规则）。
- 第 4 和第 7 项按替代机制判 pass：关闭后 run 没有结束，但已没有活动 Step（DeadEnd 让 Flow 保持运行），waiting 文档留在记录里，下一次 offer 会重新打开 intake。skill 写明长期运行的 run 不需要靠关闭再重启来清理 history。
- 没有发现严重的 Dex 规则违反。
- 较小的问题：没有子 Flow 主动上报结果的 fast path，结果完全靠轮询（最多 60s），所以 slot 释放有延迟，每次轮询还会给 account Flow 增加 history。
- 较小的问题：`ObserveTranslation` 读 `JOB_OUTCOME` 时没有带 run ID（先用 `describe_flow` 比对过 run ID，风险低；run 绑定不计分）。
- 较小的问题：offer RPC 报错（包括 Flow 不存在）一律当作拒绝，然后无限重试；account Flow 只在 Worker 启动时由 `ensure_accounts` 创建，它一旦意外关闭就不会自动重建。
- 较小的问题：operator retry 沿用同一个 vendor reference（`T-<uuid>`）。vendor 会把它当成同一次翻译，所以对已经应用过的请求，retry 不会重新翻译（业务上可以接受，不计分）。
- rubric 没覆盖到的好的地方：`SettleUnknownVendorCall` / `SettleUnknownTranslation` 在结果不明时按 vendor 最长时长继续占住 slot，避免超过 25 的并发；`--submission-number` 让调用方能安全重试；阻塞的 reqwest 设了客户端超时。
- rubric 没覆盖到的：`RpcResult::then` 在 RPC 里推动 Step，第 9 项按"只写 Attribute 并移动 Step"判为允许。
- 本次没有失败项，所以没有需要对应 skill 指引的失败。
10/10
