# 842e7585 C18-translation-accounts 评分笔记

- 总体：质量高，编译和 `dexcli visualize` 都通过（只有 2 个 `unused_resource` warning）。设计和参考不同：没有 25 个 worker Step 加 Channel，而是在锁内用 `INTAKE` AttributeMap 的 `running` 字典做 25 个槽位的信号量，`waiting` 列表做 FIFO；RPC 预留槽位后用 `StepMovement` 启动 `LaunchTranslation`，`ReleaseSlot` 把空出来的槽直接交给下一个文档。上限和不丢文档的保证都成立。
- 翻译是独立的顶层 Flow（`tr-<receipt>`），account 用 Client 启动，再用 Timer 对账等待；有身份校验、request ID、`ALLOW_IF_PREVIOUS_FAILED` 重试，基本照 skill 的 "Child jobs with their own identity" 写。vendor 幂等 key 用翻译 Flow 的 `run_id`，后来的文档不会重复这个 key。
- close：锁内设 `draining` 并清空 `waiting`；被清掉的文档仍归各自的 Submission Flow 所有，account run 结束后会自动重新提交并重新打开 account，不会丢。
- 最严重的 Dex 规则问题（不影响 rubric）：等待队列放在单个 Attribute 值里（最多 500 个完整的 `TranslationRequest`，每次 offer 都重写整个列表，vendor_account.py:28,237）。这违背了 data-handling.md 的 "Queued intent -> Channels"，值大小也可能碰到 Server 的 value 上限。
- 轮询负载：`AwaitTranslation` 对每个运行中的翻译每 2 秒轮询一次。翻译要跑几小时，长期运行的 account Flow 每小时就要多出几万次 Step 执行。已被接受的 Submission 也每 8-12 秒 `describe_flow`/`get_attributes` 一次，而且循环没有轮数上限或 Flow timeout，不符合 timer.md 自检里 "bounded Timer loop" 那一条。改用 child 通过 RPC 回报加长间隔的对账 Timer（flow.md 里的 Channel 变体），开销会小很多。
- `OfferDocument` 的 Execute 里有一段 8 秒、带 `asyncio.sleep` 的锁冲突重试循环。它有上限，符合 rpc.md 的 "bounded backoff"，可以接受。
- rubric 漏掉的地方：没有检查等待队列放在 Attribute 里的代价，也没有检查轮询频率和 history 增长。好的方面 rubric 也没给分：按翻译号查看、停止、重试，`identity_conflict` 处理，用 `previous_run_id` 防止过期重试重开新的 run，以及 verify.py 做了重启验证。
- 如果照 skill 做：data-handling.md 的 "Queued intent -> Channels" 和 patterns.md 的 long-lived parent（Channel 加固定 worker 池）能避免 Attribute 队列；timer.md 的有界轮询能避免无限轮询。
- rubric_passed/rubric_total: 9/9
