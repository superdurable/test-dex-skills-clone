# C7-adoption-withdrawal / e3a5db58 评分说明

- 整体质量较好：HomeVisitFlow 是独立的顶层 Flow，用稳定的 Flow ID `visit-<applicationNumber>` 和 requestId 启动；结果通过 `recordVisitResult` RPC 写回 `visitReports` Channel，属于 rubric 接受的替代设计。两条启动路径都设了 21 天 Flow timeout，并配了 `handleTimeout`。还加了每日 reconcile Timer（`ReconcileVisit`），报告丢失时也能恢复，这一点 rubric 没有加分。
- 最严重的 Dex 规则违反：Client 和 Flow 实例放在一个导出的、可变的模块级 `holder`（`shared.ts:45`）里，在构造之后才赋值（`registry.ts:21-23`），Steps 直接读它。这违反 skills 的 "Inject a Client provider through the Flow constructor"（patterns.md:936）和 application.md:26 的构造函数注入规则。item 4 因此失败。
- item 5 失败：visit 一侧的 tie 处理正确。counselor 一侧用的是 commit order：`decide` RPC 在锁内直接写入最终状态，`decide` 先 commit 而 `withdraw` 紧随其后时，即使两者都早于 `AwaitCounselor` 的评估，也是 decision 胜出，这违反「withdrawal wins」。skills 允许把 commit order 声明为对「same moment」的定义（definition (a)），MODEL.md:8 也写明了，所以 rubric 与 skills 之间有张力。但 rubric 明确定义了同一次 observation，按「same guarantees」不能算通过。
- 另外，skill 的 commit-order 配方要求 RPC 只改 window flag，由 Execute 决定并记录结果；本方案的 `decide` 在 RPC 里直接写 `approved/declined`，偏离了这个配方。
- rubric 没覆盖的问题：
  - controller 的 `withdraw` 没有处理 `FlowNotActiveOrNotFoundError`，run 结束后再撤回时（`main.ts:23`）会抛错。
  - `withdraw`/`decide` 持有 status lock，在 `ConcludeVisit` 持锁期间会立刻报 lock conflict，controller 没有按 attribute.md:46 做有界退避重试。
  - `recordVisitResult` 不校验 visitNumber。
  - 撤回后、`StopVisit` 完成前，状态已显示为 withdrawn。
- 能避免失败的 skill 指引：
  - item 4：patterns.md「Cancel with child Flows」的 Client provider 构造函数注入。
  - item 5：dex-app-builder SKILL.md:271 和 patterns.md「Arbitrate by business priority」。按业务优先级应选 definition (b)，即 RPC 只 publish，由 `AwaitCounselor` 的 Execute 先检查 withdrawal 再采用 decision。
- 12/14
