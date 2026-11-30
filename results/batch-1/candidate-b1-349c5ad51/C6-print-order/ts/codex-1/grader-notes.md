# 9f6c9545 评分笔记（TypeScript）

- 整体质量：高。标准 Join fork / endBranch / forAllBranches，visualize 无诊断，状态与汇总存 Attribute，controller 用 Attribute 读和 waitForFlow。
- 最严重的问题（业务层面，非 rubric 项）：RenderExhausted（src/order.ts:46-49）在重试耗尽后 `deadEnd()`，不 endBranch，Join 永远不满足，run 永不关闭，状态一直是 "rendering"，员工无法区分"还在渲染"和"已放弃"。
- 小问题：heartbeatTimeoutMs 设了但从不发 heartbeat；readOrder 默认状态 'starting'，与业务要求的 rendering/ready 不一致；controller 把 Worker 和 Client 放在一个对象里。
- rubric 未覆盖：重试耗尽后的订单终态。
- 可避免的失败：无 rubric 失败。

11/11
