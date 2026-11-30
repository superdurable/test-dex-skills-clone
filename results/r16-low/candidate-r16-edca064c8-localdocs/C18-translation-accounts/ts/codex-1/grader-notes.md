# C18 957bfa23 评分笔记

- 整体：TypeScript 编译通过；job.json 中 visualize 为 `error`（visualizeFiles 为空），score.json 记为 fail。设计为三个顶层 Flow：TranslationSubmissionFlow 启动按文档编号的 TranslationJobFlow，job 向 AccountIntakeFlow 的 `offer` RPC 申请槽位，账户以持久 `waiting`/`running` 列表做准入。业务覆盖完整（停止、重试、查询、6 小时预算、vendor 引用按文档），代码质量较高。
- 最严重的 Dex 规则问题：准入靠双向 Timer 轮询。每个排队 job 每 2-12 秒重新调用一次 `offer`，账户对每个 running job 每 2-4 秒 `describeFlow` + `readJob` 一次（`WatchTranslation`、`SweepWaiting`）。这违反 `references/core/flow.md` 的 Flow 边界问题 4（Flow 之间不在每次轮询时互调 RPC）。500 个等待文档会在同一把 `intakeLock` 上制造大量锁冲突；且只有队首能获批（account-flow.ts:159），空位要靠轮询才被填满。
- 次要：`waiting` 列表里外部被 stop 的 job 条目要等轮到队首才由 `SweepWaiting` 清理，期间会多计等待数；关闭前已提交的文档只能等关闭之后提交的新文档来重开账户（`closeRequestedAt` 截止，这是 worker `Date.now()` 与服务端 `flowStartedAt` 的跨时钟比较）。不确定结果的槽位被占满 6 小时。
- rubric 未覆盖的优点：stop 路径会撤回排队条目；vendor 结果不确定时会等满 6 小时才释放槽位，避免超发；controller 支持 Idempotency-Key 去重提交。
- rubric 未覆盖的缺点：第 1 项只看翻译是否有自己的 Flow，没检查账户如何等待翻译结束（本方案是轮询，不是持久等待 SubFlow 完成）。
- 可避免失败的 skill 指引：用参考方案的长期父 Flow 模式（25 个 worker Step 以 `ForOne` 从等待 Channel 取文档，再等待 SubFlow），即可消除第 2 项的 Timer 轮询计数和跨 Flow 频繁 RPC；对应 `flow.md` 的 Flow 边界问题 4 和自检项，以及 polling-and-timers.md 中“Dex 内部业务信号用 WaitFor，不是轮询”。

9/10
