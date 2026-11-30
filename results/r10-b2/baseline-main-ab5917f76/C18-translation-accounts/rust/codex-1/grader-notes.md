# 23f7ca69 / C18-translation-accounts 评分说明

- 总体：编译和 `dexcli visualize` 都通过。业务路径基本正确：4 个 account、hash 路由、durable submission、close 后排空并重开、top-level `TranslationFlow` 以文档为 key。但架构没有采用 skill 为这种业务形态指定的 long-lived parent 加 25 个 worker Step（SKILL.md:264），而是把 `VendorAccountFlow` 做成一个 RPC 驱动的 semaphore 账本，由每个 `DeliveryFlow` 自己持有 slot。
- 最严重的 Dex 规则问题：大量跨 Flow 的 Timer 轮询。每个 account 最多 500 个排队中的 `WaitForTranslationSlot`，每 5s 读一次 account 的 Attribute（delivery.rs:209-216）。每个运行中的翻译由 `ReconcileTranslation` 每 2s 调一次 `describe_flow`，可能持续数小时（delivery.rs:341-356）。被拒的提交每 5s 重试一次，固定间隔、没有 backoff。这违反 SKILL.md:125（不要在每次 poll 时做 Flow 之间的调用）和 :207（用 Attribute match 等待，不要轮询），history 会一直增长。
- Item 3 fail：waiting 列表放在一个 Attribute 里（`WAITING`），由别的 Flow 调来的 offer/release/drain RPC 加锁重写，没有用 Channel。这符合 rubric 的 fail 条款，也违反 SKILL.md:277。
- 设计缺陷（只在 item 3 扣分，item 2、4、7 不重复扣）：容量依赖别的 Flow 是否存活。
  - delivery.rs 中 `Err(error) => return Err(...)` 的失败路径不会经过 `ReleaseSlot`。`DeliveryFlow` 重试耗尽或被 stop 后，它的 ticket 会永久占住 25 个 slot 中的一个，或者 500 个排队名额中的一个。
  - 如果这发生在 close 之后，`running` 永远不会变空，account 一直停在 `Draining`。之后的文档每 5s 被拒一次，"重新打开" 实际上失效。
- rubric 没覆盖的问题：
  - 并发 offer 会在 `ACCOUNT` 锁上产生 lock conflict。solution 把它当作 transient 错误，用 Timer 重试，因此不丢数据，但吞吐差。
  - slot 交接要等 5s 的 promote 轮询，再加 2s 的 `StartTranslation` Timer 和 2s 的 release Timer，有空转。
- rubric 没覆盖的优点：
  - 处理了 offer 重放时的幂等（`running` 和 `waiting` 按 ticket 去重）。
  - close 带 run_id，防止关错 run。
  - `RecordTranslation` 和 stop 共用锁，锁内不调外部系统，符合 SKILL.md:275。
- 怎样避免这些问题：
  - 按 SKILL.md:264 和 patterns.md 的 Long-lived parent、Back pressure 来建模：由 account Flow 内的 25 个 worker Step 用 `ForOne` 取 Channel 中的文档，再启动子 Flow 并等待它。这样 slot 归 account 所有，不会泄漏，也不需要轮询。
  - 按 :264 和 :277，用 Channel 的 size 做准入判断，不要用 RPC 重写的列表。

8/9
