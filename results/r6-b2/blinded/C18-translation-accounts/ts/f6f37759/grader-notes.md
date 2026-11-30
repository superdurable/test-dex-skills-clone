# C18 f6f37759 评分说明

- 总体：结构清楚，编译和 `dexcli visualize` 都通过，没有诊断。`TranslationJobFlow` 是顶层 Flow，同时承担提交职责（Flow ID = 提交号 = 翻译号）。`VendorAccountFlow` 是单写者的调度器（`DispatchDocuments` / `NotifyJobs` 串行执行），用命令 Channel 和 `account-state` Attribute 自建了一个信号量。25 并发上限、哈希路由、持久重投、重开账户和可见性都成立。
- 最严重的 Dex 规则问题：admission 绕开了 skill 的规则。`offerDocument`（`src/account-flow.ts:213-217`）无条件向一个不设上限的 `account-commands` Channel 发布，从不拒绝。500 的检查放在 dispatcher 自己维护的等待列表 Attribute 上，拒绝靠异步通知。这违反 patterns.md 的 Long-lived parent 规则：admission RPC 在 `intakeClosed` 锁下检查 Channel size，不另建等待计数，关闭后直接拒绝。第 3、4 项因此失败。
- 第 4 项：关闭后到达的文档仍被收进等待列表（`README.md:51`）。账户关停时这个列表被清空，这些文档要等 10 分钟 recheck 再加 10 分钟 reoffer 才进入新的运行。文档不会丢，但不满足“from then on refused”。
- 最严重的运行问题（rubric 没有覆盖）：每个翻译中的文档都用一个长轮询 Execute（`AwaitVendorResult`，最长 24h）占住一个 Worker 槽位，而 `controller.ts:49` 没有设置 `maxConcurrentTasks`，默认等于 CPU 数。4 个账户 × 25 需要 100 个以上的槽位，槽位用完后调度 Step 会饿死。agent 自己的测试 `.dexdev/test.out`（针对最终代码运行）7 个里挂了 4 个，它没有修复，也没有说明。按 typescript.md「`maxConcurrentTasks` is the slot count」去算槽位就能避免。
- 风险：`DispatchDocuments`/`NotifyJobs` 的重试次数有限（10 次），而且没有 `executeFailure`。重试耗尽后账户 Flow 会失败，记账随之丢失，下一次运行可能超出 25 的上限。在 Dex Web 中停止翻译时，槽位要靠 reconcile Timer 才能释放，而每次调度都会重置这个 Timer，持续有流量时它永远不会触发，槽位就一直泄漏。
- 做得好的地方（rubric 没有覆盖）：vendor 幂等键带提交号，提交号支持调用方幂等重提，有运营重试、停止和 `offerAgainNow`，账户关停用 `forceCompleteIfChannelsEmpty` 原子完成。
- 对应的 skill：按 patterns.md 的 Long-lived parent skeleton 实现（固定 25 个 worker Step、`Requests.ForOne()`、锁内检查 Channel size 的 admission RPC、关闭后拒绝、每个 worker 一条关闭通知），第 3、4 项都能通过，也不需要自建调度器。
- 7/9
