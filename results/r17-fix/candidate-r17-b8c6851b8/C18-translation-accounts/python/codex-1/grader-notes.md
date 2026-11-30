# C18 c3bc2458 评分说明

- 总体：设计和参考答案不同，但正确、严谨。Submission（Flow ID 是 submission number）持久地启动顶层 `Translation` Flow（Flow ID 是 `T-<hex>`）；`Translation` 自己把 ticket 交给账户的 `admit_ticket`，账户在 `INTAKE` 锁下维护 FIFO 等待列表（上限 500）和 slot（上限 25），再通过 `grant_slot` RPC 让翻译开始调用 vendor。compile 和 visualize 都通过；services log 中 32 次 applied、1 次 duplicate，没有一个业务键被应用多次，也没有一个业务键带多个 reference。
- 最严重的 Dex 规则问题：没有违反硬规则。最大的设计代价是两个 Flow 之间的轮询很重。每个账户 run 每 5 秒跑一轮 `ServiceIntake`/`PlanIntake`，对每个 slot 做 `get_attributes` 加 `describe_flow`；每个排队中的 `Translation` 也每 5 到 10 秒读一次账户的 `VIEW`。这违背 SKILL.md "Flow boundaries" 的 usually 建议：互相按轮询调用的部分尽量放在同一个 Flow 里。
- 没有 report fast path：翻译结束后不通知账户，slot 最多空闲一个轮询间隔才被复用。skill 的 "Child jobs with their own identity" 建议用 report RPC 做 fast path，加上 Timer reconcile 兜底。
- rubric 没覆盖到的优点：stop、retry 和按 translation number 查询都齐全；vendor 结果不明时，slot 再保留 6 小时，不会超过 25 的上限；opening race 不会超出等待上限，因为账户启动时输入为空，文档始终由它自己的 `Translation` Flow 持有。
- rubric 没覆盖到的小问题：`asyncio.timeout` 和 httpx 的超时都是 6h30s，比 method timeout 6h2m 长，所以实际由 Dex 的 method timeout 截断。`retry_translation` 沿用同一个 vendor key，所以对已失败的翻译做人工 retry 时，vendor 可能只返回去重后的原结果（README 已说明）。`Services` 的 `client` 和 `http` 在构造后才赋值，与 reference 的 holder 做法相同。
- 第 9 项：`grant_slot`、`stop_translation`、`retry_translation` 在 RPC 结果里启动或取消 Step。SKILL.md 第 121 行允许这样做，而且 RPC 内没有外部调用，所以判为通过。
- 第 6 项：被拒绝后的重新提交用 WaitFor Timer 的 GoTo 循环，不用 Step retry。这符合 skill 的 "Not ready is a normal loop"，保证相同，所以判为通过。

10/10
