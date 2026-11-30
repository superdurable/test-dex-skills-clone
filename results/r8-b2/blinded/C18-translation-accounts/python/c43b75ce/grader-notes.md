# c43b75ce / C18-translation-accounts 评分笔记

- 总体：质量高，但没有采用 reference 的 SubFlow 设计，而是反过来做：每篇文档对应一个顶层 `TranslationJobFlow`（Flow ID = 提交号 = 翻译号），这个 Flow 自己把文档 offer 给账户；账户的 25 个 worker 用 `grant_slot` RPC 授予运行名额，再用 `JOB_FINISHED` ChannelMap 加 Timer 对账（`describe_flow`）等待结束。关闭、回退、500 上限、hash 路由、计数，全部符合 skill 里 long-lived parent + closable intake 的骨架（`vendor_account.py:157-174`）。
- 最严重的风险（rubric 没有覆盖）：offer 结果不明时重试会产生重复 ticket。若同一份文档的一份副本已被 worker 拿走、正在 Dispatch，另一份在关闭时被 DrainWaiting 退回，而 `return_ticket` 先于 `grant_slot` 提交，那么 job 的 `AwaitSlot`（AnyOf 只有获胜的 Condition 消费消息）会按“被退回”处理，进入 `WaitToOffer(reopen=False)`；此时 STATE 已经是 translating，账户的 AwaitJob 一直看到 job 在 running，旧 run 永远不结束，job 又一直收到 CLOSED。结果是这个账户卡死，直到运维手动 stop 这个 job（`translation_job.py:216-223`，`vendor_account.py:205-232`）。概率很低，但这是自定义 grant/return 协议的活性缺陷。skill 要求退回路径“按请求幂等、不会退回两次”，按这条落实就能避免。
- 次要问题：`Deps` 在构造之后才填入 client 和 flow（`translation/deps.py`、`app.py:25-35`），违反 application.md “Inject dependencies through constructors / Client provider”。`STATE` 由加锁的 RPC 写、由不加锁的 Step 写，visualize 报了 `lock_requirement_not_declared`；按当前流程这些写入不会并发，影响小。
- 业务风险（rubric 未计分）：`stop_translation` 用 TERMINATE 停止 job，但没有通知供应商，账户 60s 内就释放名额，供应商那边实际可能超过 25 个并发。另外，计时器胜出的同时 job 恰好上报完成时，会留下过期的 `JOB_FINISHED` 消息；之后如果在同一个 run 内重试同一个翻译号，名额会被提前释放。
- 关闭时被退回的文档不会自己重新打开账户（reopen=False），只能等下一份新文档或运维 `open_account`。README 写明了这一点，符合 rubric 的“kept for the next run”。
- rubric 没覆盖的优点：提交即持久化，同一个 Flow 承担提交和翻译；vendor 幂等键用翻译号，天然避开 SubFlow ID 复用的问题；在 RPC lock conflict 时用 `retry_after`；controller 提供了 look up / retry / stop 翻译号的操作。
- rubric 的盲区：没有考虑“非 SubFlow、由 job 主动 offer”这类协议下重复消息与退回之间的竞争，也没有考虑 stop 之后供应商实际并发的问题。

rubric_passed/rubric_total: 9/9
