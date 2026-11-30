# b3259e36 / C4-budget-revision 评分笔记

- 整体质量高：一个 `apply-turn` token Channel 覆盖 OpenDraft -> ComputeFigures -> SaveSheet 三个 Step，每个出口（saved / failed / withdrawn）都把 token 还回去；检查并行 `goToMany`；`finished.forN(count)` 汇合并以 `gracefulComplete` 输出报告，同时存 Attribute `report`。
- 时间预算正确：CheckApproval 方法超时和心跳超时都是 5h，ComputeFigures 10 分钟，重试 2 次有上限；`cancellationSignal` 传给 `node:http`，并特意避开 fetch 的 5 分钟 headers 超时。
- 服务日志：`applied_more_than_once` 和 `several_references` 都为空；agent 自己注入了 unavailable 和 obsolete 故障做了验证；`services-summary.json` 显示 1 次 obsolete compute、4 次 ok compute、4 次 applied save，withdrawn 的调整没有保存，支持第 5 条。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败。job.json 的 error 是环境原因（工作区无 `node_modules`，`typescript_analyzer_failed`）；我在 scratchpad 副本上用 dexcli v1.48.1 加 `--typescript-compiler` typescript 5.9.3 复跑，`valid: false`（参考答案用 v1.47.20 检查）。7 个 `hidden_dex_decision`：`endApplied` / `endNotApplied` helper 返回 `deadEnd()`，Execute 没有直接返回 Dex decision；另有 2 个 `dynamic_resource_access`：在 `.map` 回调里调用 `departments.get`（:398、:484）。Dex Web 无法画出这些出口边。
- 次要：README 承认 spreadsheet 服务没有幂等键，结果未知时重试可能重复调用，这是服务本身的限制；TS 调用可观察取消，所以不需要客户端超时。
- rubric 没覆盖到的：visualize 的 blocking 诊断不在编号条目里，因此 15 项全过但 objective 失败；开始时间取在拿到 token 的 AwaitTurn Execute（:240），与 Python 参考答案在 OpenRevisionDraft 取时间等价，rubric 第 7 条写的 "(compute Step)" 像是原 pattern 的残留。
- 能避免失败的 skill 指导：`dex-app-builder/SKILL.md:496` 和 `references/fdg-authoring.md:252`（"Return Dex decisions directly from Step methods. Helpers may compute input or record state."）以及交付前 "fix every `dexcli visualize` error diagnostic"（`references/verification-handoff.md:255`）。
- 15/15
