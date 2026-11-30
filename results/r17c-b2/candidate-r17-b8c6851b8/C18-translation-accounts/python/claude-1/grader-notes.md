# 211206cd / C18-translation-accounts 评分笔记

- 总体：质量高。设计与 reference 不同：submission 与 translation 合并成一个以提交号为 ID 的顶层 `TranslationJobFlow`；账号 Flow 的 25 个 worker 通过 `grant_slot` RPC 授权、再用 DescribeFlow 按 run ID 观察 job 结束。上限、精确等待计数、关闭排空、重开、vendor 幂等键都正确。services log 显示 183 次 applied，没有重复 applied，也没有多 reference。
- 最严重问题（成本，不是规则违反）：`WatchTranslation` 每 30s 用一次 reconcile Timer 加 DescribeFlow（account_flow.py:101-119）。skills 允许"在 reconcile Timer 上读 child run status"（SKILL.md:361），但一个 6h 翻译约产生 720 次 Step 执行，乘以 25 个 slot，全年运行的账号 Flow 的 history 会快速增长。skills 的 Flow-boundary 问题（flow.md:44,215：Flow 间不应在频繁事件上互相调用）会建议让 job 结束时通知账号，只保留长间隔的 reconcile 作兜底。
- 次要缺陷：job 被 `return_to_submitter` 交回后，`OfferToAccount` 的 `OFFER_ROUND` 不变（只在被拒时 +1），request_id `admit:{run}:{round}` 与之前被接纳的那次相同。对仍在 HandBackWaiting 中的旧账号 run，locking RPC 直接返回记录的"accepted"。job 以为已入队，要等 300s 的 `CheckAccountStillHoldsUs` 兜底才重新提交。文档不丢，只是延迟。
- 其他：`RetryOfferLater` 固定 30s、没有 backoff，长时间被拒时 job history 线性增长；`AwaitGrant` 也有 5 分钟轮询。两条 REQUEUE 可能让同一 job 在新 run 中排两次，`grant_slot` 的 `STATE!="queued"` 检查能挡住重复翻译。visualize 的 `lock_requirement_not_declared` 两条警告来自用 `CLOSING` 锁保护其他 Attribute，语义正确，但没有声明 writes_require_lock。
- rubric 未覆盖的：好的一面是 job 侧有 `CheckAccountStillHoldsUs` 兜底（账号 run 消失时自动重提交），以及 vendor 4xx 立即失败并记录 ERROR。坏的一面是 Flow 之间轮询频率带来的 history 成本，rubric 不打分。
- 遵循 skills 中 Flow-boundary 的"频繁跨 Flow 调用"检查（flow.md:44），可避免 30s 轮询；按 RPC request_id 的去重规则（同一 run 上同一 request_id 返回记录的回复），每次新的 offer 都应换一个 request_id，可避免交回后被缓存的"accepted"。

10/10
