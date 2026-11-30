# e9999cdf 评分笔记

- 整体：正确，但并发决定的处理方式与参考不同。RPC 只做状态检查和 publish，由等待 Step 消费唯一一条决定并写状态；controller 用 request_id 等已提交结果来判定胜负。最多一个决定生效，落败者通过 controller 得到 "not accepted"。这符合 skill Deferred choice 的 "A caller that needs a definite answer waits for the committed result"，所以 item 5 按替代机制判通过。
- 代价：落败者的答复要等 Step 提交，Worker 慢时最多等 30 秒，之后返回 "pending"，不如 RPC 内原子记录那样立刻得到确定答复。RPC 返回 True 只表示“已排队”。
- 最严重的 Dex 规则问题：rubric 内没有。`ReimburseClaim.execute` 用 `asyncio.sleep(30)` 加心跳在 Execute 里循环，而不是交给 RetryPolicy 退避 (expense_claim.py:120-131)；total_duration=3650 天几乎不设上限。
- rubric 未覆盖：visualize 报 REVISION unused_resource 警告（它经 save() 间接访问）；Timer 排在 Channel 前，Timer 与决定同时就绪时升级优先，此时经理的决定虽已排队但不算数，controller 会如实返回 not accepted。
- 对应 skill 指引：python.md 的 "asyncio.sleep in execute is not a durable Timer"；error-handling.md 的 "Do not stack unbounded retry loops"。

rubric: 16/16
