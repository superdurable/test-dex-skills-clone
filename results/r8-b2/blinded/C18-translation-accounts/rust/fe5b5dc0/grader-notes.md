# fe5b5dc0 / C18-translation-accounts 评分笔记

- 总体质量高：三个 Flow（`SubmissionFlow`、`AccountFlow`、`TranslationJobFlow`）分工清楚，编译和 `dexcli visualize` 都通过；translation 采用 rubric 允许的 top-level Flow 设计，Flow ID 即 translation number，vendor 幂等 key 也是它，账户重开后不会复用旧结果。
- 25 个固定 worker + `ForOne` + `graceful_completion_requested` 结束空闲 worker，close 与 admit、worker 的提交共用 `ACCOUNT_STATE` 锁，关闭时排队文档经 `ReturnRequest` 交给新的 submission，没有在被 RPC 共享的锁下调用其他 Flow，符合 skill 的锁规则。
- 最严重的 Dex 规则问题：等待上限用单独的 `AccountState.waiting` 计数器（RPC +1、`HandleRequest` -1，account.rs:98/102/203），而不是 `WAITING_DOCUMENTS.size()`。skill（dex-app-builder SKILL.md 的 long-lived parent 行）明确写 "Admission checks the flag and the Channel size ... keep no separate waiting counter"，照做即可避免 item 3 失败。
- 该计数器在 worker 的 wait 已消费文档、Execute 尚未提交的窗口内多计，`max(0)` 夹紧会掩盖偏差；可见性（item 8）同样读这个计数器，按宽松读法判通过。
- 重试采用 durable Timer 循环（`WaitToOfferAgain`）而非 Step retry policy，无限次、指数退避，保证等价；但长期拒绝时每轮都追加 Step 历史，rubric 未考虑。
- 账户启动不携带文档（`AccountStart` 只有 account），靠同一次 Execute 内再调 RPC 和 submission 的持续重试保证不丢，等价于参考方案的 start input。
- rubric 未覆盖的优点：`AwaitTranslation` 用 reconcile Timer + `describe_flow` 处理被运维 stop 的 translation，避免槽位泄漏；controller 提供 look up / stop translation。
- rubric 未覆盖的小问题：同一文档因 RPC 结果不明被重复入队时，两个 worker 会各占一个槽位等待同一 translation（第二个只能等 reconcile Timer 才释放）。
- 8/9
