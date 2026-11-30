# 0b88daeb / C4-budget-revision 评分说明

- 总体质量高：Flow 结构与参考答案一致（fork -> CheckApproval -> AwaitSheet(ForOne token) -> OpenDraft -> ComputeFigures -> SaveSheet），三个阶段各自 2 次重试并各有 ExecuteFailure 路由到记录 failed 并归还 token 的 Step；obsolete 在同一 Execute 记录 withdrawn、归还 token 并 dead_end。
- 没有发现严重的 Dex 规则违规。WaitFor 纯净；token 只有一个、只在 StartRound 发布一次；join 用 `DONE.for_n(count)`，rejected/failed 的审批分支也发布 DONE，计数正确；空列表用 `Wait.skip_immediately()` 处理。
- 时间预算：CheckApproval 的 method timeout 是 4h30m，heartbeat 是 5h；ComputeFigures 的 method timeout 是 10m，heartbeat 是 15m；两者都 `maximum_attempts=2`，retry 有界。同步 urllib 调用设置了 client timeout（审批 4h15m，compute 480s），满足 rubric 对不能观察取消的调用的建议。
- rubric 没覆盖的弱点：controller 不传 `--round-id` 时用随机 uuid 作 Flow ID，重试 start 会创建第二个 round；注释说 "retrying the same start never creates a second round" 只在调用方传入业务 ID（如季度+区域）时成立。按"每个 round 一个 Flow ID"判通过，但更好的做法是从季度和区域推导 ID。
- rubric 没覆盖的弱点：`department-outcomes` AttributeMap 只在 `_finish` 里写，visualize 给出 `unused_resource` 警告（它通过 helper 间接访问，属于 analyzer 限制，不是错误）；DONE Channel 和 AttributeMap 重复保存结果，略冗余但可让 controller 实时读取进度，合理。
- rubric 没覆盖的优点：额外处理审批结果不是 passed 的情况（记为 rejected，不进入临界区），以及审批失败两次记为 failed，保证报告覆盖每个部门。
- services-summary 里 Legal 的 open_draft applied 两次，来自两个不同 round 的测试（日志 03:25:50 和 03:26:47），不是同一 round 内的重复副作用；日志也显示 open/compute/save 严格串行，互斥生效。
- 无失败项，无需引用额外 skill 指导。

15/15
