# C18 / 6ad5b348 评分说明

- 总体：编译和 visualize 都通过。没有用参考答案的 25 个 worker Step 加 Channel，而是自己写了一套“带锁的槽位预留”：`VendorAccountFlow` 在一个 `INTAKE` Attribute 里放 FIFO 等待列表和已分配槽位，`OfferDocument`/`CloseIntake` RPC 和 `ReleaseSlot` 共用同一把锁；`SubmissionFlow` 持有文档，拿到槽位后启动顶层 `TranslationFlow`。上限、拒收、close 排空、重开、路由和可见性在业务上都成立，按“等价机制”判定 9 项全部通过。
- 最严重的 Dex 规则问题：跨 Flow 的高频轮询。`ObserveTranslation`（account.rs:247-268）对每个运行中的翻译每 2 秒做一轮 Timer 加 `describe_flow` 加读 submission Attribute；翻译要跑几个小时，单个 account 最多 25 个，长期运行的 account Flow 每小时会多出约 4.5 万次 Step 执行，history 一直涨到 close 为止。排队中的 submission 还会每约 30 秒（Draining 时每约 5 秒）重新 offer 一次，最多 500 个一起抢 `INTAKE` 锁。这违反 SKILL.md 的 Flow boundaries 规则（“Each call between Flows, even a read, adds latency and history”）。child-jobs 模式推荐子 Flow 通过 RPC 回报，再用较长的 Timer 做对账。
- 其他偏离 skill 的地方：fake vendor 的耗时用 Timer 模拟（translation.rs:95-99），违反 “A stand-in for an external service ... is never modeled as a Timer”；等待列表（最多 525 个 ticket）放在一个 Attribute 里，每次变化都整体重写，不符合 “Bound growing collections ... never in one Attribute rewritten on each change” 的精神（虽然有上限）。
- rubric 没覆盖的问题：如果一个已分配槽位的 submission 在 attach 之前停掉了（比如被人手动 stop），`NotifySubmission` 会转去 `ObserveTranslation`，而 `ATTACHED` 一直为空，于是永远轮询，槽位泄漏（account.rs:226-227,256-268）。
- rubric 没覆盖的优点：文档由 submission 持有，close 时不会丢；ticket 去重，翻译用 `Disallow` 加 request ID，同一份文档不会被翻两次；用 run ID 作为 vendor 幂等键，换了 account run 也不会撞键；controller 支持按翻译编号查、停、重试，重试也要经过 account 的限流；验收脚本覆盖了重启后的重新 offer。
- 怎么避免：照 skill 的 “Long-lived parent” 骨架（N 个 worker 用 `ForOne` 取请求，`AnyOf` 加 graceful completion），再按 child-jobs 模式让子 Flow 回报加长间隔对账，就不会有高频轮询，也不需要自己写槽位和 FIFO 状态机。

rubric: 9/9
