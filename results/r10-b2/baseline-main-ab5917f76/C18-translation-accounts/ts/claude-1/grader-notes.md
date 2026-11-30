# C18-translation-accounts / b5c4d47a 评分笔记

- 整体质量高：三个 Flow（VendorAccountFlow、TranslationJobFlow、DocumentSubmissionFlow）同一 Registry；account 用固定 25 个 worker Step + `waitingList.forOne()`，admission RPC 在 `intakeClosed` lock 下查 Channel size，close 后 worker 交回文档、空闲 worker 经 `GracefulCompletion.requested()` + `deadEnd` 结束，与 skills `patterns.md` 的 closable intake 骨架一致。agent 本地对真实 server 跑了 `src/verify.ts`，全部通过（含 close 后 505 个文档不丢、重开 account）。
- 设计差异（均判为等价）：translation 是 top-level Flow，由 submission Flow 先以翻译号启动并停在 `AwaitSlot`，account slot 通过 `beginTranslation` RPC 放行，再经 `slotDone` + reconcile Timer 持久等待；refusal 用持久 Timer 循环（`WaitBeforeOffer`）而不是 Step retry；重开 account 不带 start input，文档留在 submission Flow 里稍后再 offer。都满足不丢、不重复、无竞争。
- 最严重的 Dex 规则问题（不影响 rubric）：`admitDocument` 在 lambda 里调 `runningSlots.get`（account-flow.ts:277），visualize 报 `dynamic_resource_access`。另一个 visualize error（`GracefulCompletion.requested()` 的 `dynamic_wait_condition`）是 analyzer 不认识 skills 推荐的 graceful completion Condition，属于工具缺口，不算方案的错。
- rubric 没覆盖的问题：`ReportToAccount` 只有 `maximumAttempts: 10`，失败会让已完成的翻译 Flow 失败（slot 由 reconcile 回收）；`StartTranslation` 7 天 retry 耗尽会让整个 account run 失败，连同等待中的文档；translation Flow 的 14 天 timeout 含排队时间，超时后文档被 slot 静默跳过（但 Flow 记录保留，可由 operator retry）；`Services` 用 `!` 字段在构造后注入依赖。
- rubric 没覆盖的优点：admission 按翻译号去重（等待中或运行中），`rotateAfterDocuments` 主动关闭 intake 以限制 history，`stopTranslation` 停止后主动释放 slot，operator 的 lookup/retry/stop 都有。
- 可避免的问题：把 RPC 里的 AttributeMap 访问改为直接循环（visualize 的资源直接访问规则）；对跨 Flow 通知 Step 用足够长的 retry 或 `ExecuteFailure.proceedTo`，参见 skills 的 durable retry 指导。

9/9
