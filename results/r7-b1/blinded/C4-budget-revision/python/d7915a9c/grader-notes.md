# C4-budget-revision / d7915a9c 评分说明

- 整体质量高：Flow 结构几乎与参考设计一致。`StartRound` 在 fork 的同一个 Execute 里发布唯一 token，`join.fork` 每个部门一个 `CheckApproval` 分支；`EnterRevision` 用 `TOKEN.for_one()` 做 handoff，不做受保护工作；open、compute、save 三个独立 Step，各自 `maximum_attempts=2`，都有 `ExecuteFailure` 路由到 `RevisionFailed`（释放 token 并记 failed）；obsolete 在 compute 内释放 token 并 `end_branch`。
- 汇总用 Join `for_all_branches`（rubric 允许），报告同时写进 `REPORT` Attribute 和完成输出；compile 和 visualize 都通过，test-result.json 显示真实跑通（A failed、B saved）。
- 最严重的 Dex 规则问题：controller.py:28 默认 Flow ID 是每次运行随机的 `uuid4`，只有传 `--round-id` 才稳定。controller 重跑会对共享预算再开一轮、重复调整。request_id 由内容推导，但配上随机 Flow ID 起不到去重作用。
- 小问题（不扣分）：`stage_options` 把 heartbeat timeout 设成等于 method timeout，符合 skill 中"一次沉默调用至少等于 method timeout"的下限，但没有留余量。
- 小问题（不扣分）：`CheckApproval` 拒绝或耗尽时 `started` 为空串，报告里这类部门没有开始时间。业务上可以接受，因为它没进入 apply 阶段。
- rubric 没覆盖的优点：approval 检查本身也有失败路由（`ApprovalFailed`），不会让 join 永远等不到；空列表直接完成；controller 校验部门名唯一，并限制最多 100 个部门。
- rubric 没覆盖的缺点：`SaveRevision` 保存后才释放 token，如果保存成功但提交失败，重试会再存一次，这要求真实服务幂等。README 已说明这一点，fake 服务不受影响。
- 避免第 10 项失败的 skill 指引：`dex-app-builder/references/core/patterns.md`「Root Flow admission」和 `error-handling.md`「start identity」："Use a stable Flow ID for the logical operation… Derive the Flow ID from the logical operation or resource." 应该要求必须传入 round 身份（如季度加区域），或从中推导，不应默认随机 ID。

13/14
