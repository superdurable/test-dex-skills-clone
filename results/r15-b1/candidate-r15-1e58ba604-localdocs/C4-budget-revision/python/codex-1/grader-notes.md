# 483b8b24 / C4-budget-revision 评分笔记

- 整体质量高：编译与 `dexcli visualize` 都通过；调用真实提供的服务（无 stand-in），services-log 显示各 adjustment 的 open/compute/save 严格串行，unavailable 重试与 obsolete 路径都按预期走，没有重复 apply。
- 设计没有用 token Channel，而是"审批通过后发布到 `approved-adjustments` 队列 + 单一消费者循环"（`TakeApprovedAdjustment` -> `OpenDraft` -> `ComputeRevision` -> `SaveRevision` -> 回到队列）。单消费者天然保证临界区互斥、无竞争、持久，按 rubric 第 2 条"等价机制"判通过；第 4/5/9/13 条也按该等价机制解读。
- 最严重的问题（第 10 条失败）：controller 对所有轮次使用固定 Flow ID `regional-budget-revision`（controller.py:27），而不是按季度/区域派生的每轮 Flow ID。作者的理由是借此拒绝重叠轮次，但这样 Flow ID 不再是"一轮"的业务身份，下一轮启动后上一轮的报告无法再按 Flow ID 读取（README 也承认需要先导出）。
- rubric 未覆盖的优点：`asyncio.timeout` 给每次 HTTP 调用加了客户端超时；StartFlow 用由完整请求派生的 Request ID；空列表直接 force_complete；controller 提供进度读取（AttributeMap）。
- rubric 未覆盖的风险：`TakeApprovedAdjustment` 没有 `ExecuteFailure` 路由（Execute 只写 Attribute，实际几乎不会失败，但单消费者一旦失败会卡住全部剩余 adjustment，影响面比 token 方案更大）；`FinalizeRound` 用 force_complete 取消空闲消费者，属安全用法。Idempotency-Key 用 `run_id:step_execution_id`，是否跨重试稳定未核实。
- `MAX_DEPARTMENTS = 254` 把部门数上限绑到 Worker 并发槽位，属于部署假设，prompt 说部门数可变，略显僵硬。
- 若遵循 skill 中 "The Flow ID is the business identity"（SKILL.md:207）并把轮次号放进 Flow ID，可避免第 10 条失败；重叠轮次的互斥应另行设计，而不是复用 Flow ID。
- 若遵循 control-structures.md 临界区模式中 "Enter ... options: ExecuteFailure -> Release"，handoff Step 也会带失败路由。

rubric_passed/rubric_total: 14/15
