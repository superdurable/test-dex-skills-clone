# C16-water-meter-bursts / a545b825 评分笔记

- 整体质量：较好。每个 meter 一个 Flow（Flow ID = meterId），一个消费 Step `HandleReading` 用 `forOne` 按顺序处理，两次服务调用都在 Execute 里，consumption reference 用 `meterId:sequence`，用 `forceCompleteIfChannelsEmpty` 带 fallback 关闭 run。
- controller 采用 start-first：`ALLOW_IF_NOT_RUNNING` + 按 reading 派生的 `requestId` + `ignoreAlreadyStarted`，AlreadyStarted 时带 per-reading `requestId` 调 RPC，not-active/closing 时重新 start。这和技能 "Drain an external Channel" 的 controller 写法完全一致，所以虽然 rubric 写的是 RPC-first，第 4 项仍判通过。
- 最严重的 Dex 规则问题（第 7 项失败）：`submitReading` RPC（`src/meter-flow.ts:101-106`）自己做去重，锁住、读取并改写 `received-sequences` Attribute。同一 meter 的并发 RPC 因此互相锁冲突，controller 只好加 `RpcLockConflictError` 退避分支（`src/controller.ts:37`）。去重本来就可以交给 consumption 的 reference。
- 能避免这个失败的技能规则：`channels-and-updates.md` 里 Drain 一节写明 "The RPC only validates the message and publishes it... The consuming Step owns all state, so concurrent RPCs never hit a lock conflict."
- rubric 没覆盖的不足：`progress()` 靠 `e.constructor.name === "FlowNotFoundError"` 判断错误类型，很脆弱；`package.json` 里 `@superdurable/dex` 写的是 `"*"`，只有 lockfile 锁在 1.45.17；`HandleReading` 的类型用 `as unknown as Step<Reading>` 强转；`received` 在一次 run 里只增不减（突发规模下问题不大）。
- rubric 没覆盖的优点：RPC 调用带 per-reading Request ID；重试有上限，用尽后明确报 "not confirmed"，让 gateway 重发；读 progress 用的是 Client `getAttributes`，不走 RPC。
- 客观检查：compile 通过。visualize 在 job.json 里是 "error"，没有诊断信息，也没有 visualizeFiles，原因不明，按 fail 记录，没有重跑。
- 服务日志：add_reading 和 check_reading 各 50 次，没有重复 apply 的 reference。

rubric_passed/rubric_total: 7/8
