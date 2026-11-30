# 7b9dabd9 / C4-budget-revision 评分笔记

- 总体质量高：Python 单文件 Flow + AsyncClient controller，compile 和 `dexcli visualize` 均通过，`.verify/` 下还有真实 server-zd 上的并发和失败路径验证。
- 设计与 reference 不同：没有用 token Channel，而是让 approval 检查把结果发到 `APPROVAL_RESULTS` Channel，由唯一一条 `TakeApprovalResult -> OpenRevisionDraft -> ComputeRevisedFigures -> SaveRevisedSheet -> RecordDepartmentOutcome` 串行链消费并循环。互斥由"全 Flow 只有一个 applier 分支"保证，持久、无竞争、无重复，满足 item 2 的业务保证，按 rubric 第 2 条"不同机制同等保证"判通过。
- 每个 section Step 都有 `on_execute_failure_proceed_to(RecordApplicationFailure)`，失败和 withdrawn 都回到同一个消费者，不会卡住其他部门。
- 最严重的 Dex 规则问题：无。小问题：`RoundState` 把全部 999 个部门存进一个 Attribute 且每步整体重写，部门数大时接近 Attribute 值大小上限，可改用 AttributeMap（rubric 未覆盖）。
- withdrawn 路径多经过一个 `RecordDepartmentOutcome` Step 而不是在 compute 里直接记录并结束分支；在串行链设计下等价。
- rubric 遗漏：未考虑"单消费者串行链"这种替代互斥设计，item 2/4/5/9/13 的措辞都以 token 为前提，评分时需按等价保证解读；也未检查报告 Attribute 的大小和 closed Flow 保留期（本解法显式配置了 400 天保留，是加分点）。
- 相关 skill 指引：`core/patterns.md` 的 Critical section（token Channel）是 rubric 期望的写法；本解法未照搬但结果正确。
14/14
