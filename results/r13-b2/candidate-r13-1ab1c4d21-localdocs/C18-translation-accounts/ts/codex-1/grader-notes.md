# ada2753e / C18-translation-accounts 评分说明

- 总体：代码整洁，编译与 `dexcli visualize` 均通过。设计把每个文档做成顶层 `TranslationJobFlow`（兼任 submission Flow）。`VendorAccountFlow` 是无 Step 的 Entity 记录，用加锁 RPC（`offer`/`release`/`closeIntake`）管理 permit。路由、被拒后的持久重试、vendor 幂等 key、可见性、时间预算都做对了。
- 最严重的 Dex 规则问题：并发和等待队列没有用 long-lived parent 模式（N 个 worker Step 从 Channel `ForOne` 取文档）。现在的做法是一个 Attribute 里存 permit/等待列表，排队任务每 2-4 秒用 Timer 轮询（`translation.ts:59-93`），这正是 rubric 列出的 "counter checked and retried with a Timer"。名额释放后要等下一轮轮询才会被用上。每个账户最多 500 个排队任务一直在轮询，读负载很高。
- 名额泄漏：permit 和等待条目只有 job 自己调 `release` 才会清掉。job 一旦被外部 `stopFlow`、超时或其他方式结束，ticket 会永久占住 running 或 waiting 位置，没有回收机制（第 2、3 项失败的原因之一）。
- 第 4 项：close 与 offer 同锁，运行中的任务能完成，排队文档会保留，这些都做对了。但账户 run 永不结束，`closed` 只是 Attribute 标志，不满足 "then it shuts down"。
- vendor 调用使用 undici 并同时传入 `AbortSignal` 和客户端超时，可以取消。`ReconcileUncertainCall` 在结果不明时保留名额 6 小时，比较保守，可以接受。
- rubric 没覆盖的优点：stop/retry RPC 是协作式的，Idempotency-Key 派生 submission number，vendor 返回结果做了校验。没覆盖的缺点：closed 状态下排队任务一直空轮询；退避间隔是固定的几秒，没有按文档时长（数小时）设计。
- 可避免失败的 skill 指引：SKILL.md 决策表 "At most N jobs run at once per owner, with a bounded waiting list and a close that drains" 指向 Long-lived parent 和 Back pressure（`patterns/parallel.md`）：N 个 worker 共享一个 Requests Channel；"The admission RPC checks the Channel size ... Do not keep a separate waiting counter"；close 后 idle worker 通过 graceful completion 结束，run 完成。照做就能避免第 2、3、4 项的失败。
- 7/10
