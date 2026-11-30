# C18-translation-accounts / e2b89725 评分说明

- 总体：工程很细，三个 Flow（`VendorAccountFlow`、`SubmissionFlow`、`TranslationFlow`）同一个 Registry，compile 和 visualize 都通过。设计和参考答案不同：等待队列和运行中列表都放在一个 `account-state` Attribute 里，由一个调度循环在锁内按 FIFO 预留名额，再用 Timer 每 3 秒 `describe_flow` 轮询顶层 translation Flow 是否结束。
- 最严重的 Dex 规则问题：关闭 intake 之后，account run 永远不结束。`UpdateRunningTranslations` 排空后只把 intake 设成 `closed`，又回到 `ScheduleTranslations` 无限等 `WAKE`（account.py:202,210,96），不符合需求里的 "then it shuts down"（rubric 4 明确列为 fail）。
- 连带风险：account 用 `DISALLOW` 加固定 `request_id=account` 启动（submission.py:123），按 SDK 文档，request ID 相同时返回最近一次 run。所以 account run 一旦因失败或被人工停止而结束，就再也开不起来，该账户的所有 submission 只会一直重试。现在没出问题，只是因为 run 永远不结束。
- 其他扣分外的观察：`acknowledged` 两阶段准入会让队首未确认的文档挡住整个队列，可能短暂空出名额；永不结束的 Flow 里一直跑 3 秒轮询循环，history 会不断增长；`match_started_attempt` 发现 ATTEMPT 不同时直接丢掉这个名额，文档不会再派发（只有人工 retry 编号冲突时才会遇到）。
- rubric 没覆盖的优点：offer 按 submission 编号去重；RPC request ID 按轮次稳定；vendor 幂等键用 translation run_id；translation 的 stop RPC 用 run_id 加锁防误停；controller 有 lookup、retry、stop。
- rubric 没覆盖的缺点：队列放在一个 Attribute 里，最多 500 条完整 Submission，每次改动都要整体重写这个值；skills 推荐用 Channel 加 `size()`。
- 怎样避免：照 dex-app-builder SKILL.md 决策表里 "At most N jobs run at once per owner ... close that drains" 一行，以及 patterns.md 的 Long-lived parent 和 Back pressure：N 个 worker Step 用 ForOne 从 Channel 取文档，空闲 worker 通过 graceful completion Condition 结束，run 就能结束；新文档用允许复用的 ID reuse policy 启动新 run。

8/9
