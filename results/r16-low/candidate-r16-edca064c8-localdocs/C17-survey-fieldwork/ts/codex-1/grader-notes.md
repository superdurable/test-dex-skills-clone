# C17-survey-fieldwork / c8454fd9 评分笔记

- 总体质量：高。FieldworkFlow 是独立的 top-level Flow，Flow ID 只由 fieldwork number 派生。study 用稳定的 Request ID 启动，并按持久化的 `fieldwork-request` 核对身份后才认领，被拒的 panel 单独记成 notAdmitted。study 用 Timer 驱动的 reconcile 通过 Client 读取子 Flow 的终态，所以 team 用 StopFlow 停掉的 run 也会被记成已结束。30 天 Flow timeout 配了 HANDLER，超时后走同一条 stop 路径，并调用 panel 的 stop。所有 WaitFor 都只用 Timer 或 Channel。
- 客观检查：compile pass。harness 的 visualize 是 `error`（工具本身失败，没有分析结果），所以记为 skipped。workspace 里 agent 自己生成的 `.dex/graphs/*.json` 都是 valid，只有 `start_input_unresolved` warning。
- 最严重的 Dex 规则问题（不计分）：study 的停止调用和 controller 的停止调用对每个 run 都用固定的 RPC Request ID `"request-fieldwork-stop"`（fieldwork.ts:257）。这违反了 skill 和 SDK 文档里"同一个 Request ID 只用于同一个逻辑调用"的规则。因为 Request ID 按 run 去重，而且两次停止的效果相同，实际影响有限。
- 次要问题（不计分）：BeginPanel、PollPanel、StopPanel 在持有 `fieldwork-progress` 的 lock 期间调用外部 panel 服务（fieldwork.ts:21-28）。没有带 lock 的 RPC，所以不会出现 RPC 被拒的问题，但 skill 建议 lock 只覆盖短的提交。
- rubric 没覆盖的问题：
  - quick study 的报告把 quorum 之前就被 team 停掉或超时结束的 panel 也放进 `stoppedFieldworkNumbers`，没有列为已结束（study.ts:45-46）。
  - full study 把 stopped 列成 failed。
  - panel 报告失败时 Flow 以 completed 结束，失败只记在输出里，按 Flow 状态查询的人看不到失败。
- rubric 没覆盖的优点：controller 提供了 fieldwork 的 lookup、retry、stop 和直接启动。服务日志里同一 number 用多个 reference 被应用多次，都是 agent 在 stop 或结束之后用新的 Request ID 故意做的重试验证，不是重复副作用。
- 本轮没有失败项，不需要指出能避免失败的 skill 指引。如果遵循 SDK `RPCInvokeOptions.requestId` 的说明，给每个调用方派生自己的 stop Request ID（例如 `stop:<study Flow ID>:<run ID>`），就能避免上面那个 Request ID 问题。

9/9
