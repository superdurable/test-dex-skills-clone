# 4455339d (TypeScript) 评分笔记

- 业务覆盖完整：取消信号一直传到 fake、按 Step type 取消、显式 withdraw、稳定 dispatch reference、告警 Attribute。但两处"并行分支汇合"都用普通 Channel 实现（`locations`、`crewAnswers`），由单独的 Await Step 取消 Step，没有用 Join，也没有用 first-win 的 sibling cancel。
- 最严重的 Dex 规则问题：core/channel.md:5 写明 "To join parallel branches, use a Join"，Channel 只用于 commands/approvals/events。TS 的 first-win 惯用写法见 typescript/patterns.md:176-177（"the winner returns withCancelingSiblingSteps"）。
- 第二个问题：geocode 和 RequestCrew 的调用会静默好几分钟，却用默认 1 分钟 heartbeat，也不发 heartbeat。按 SDK 文档（step.d.ts：defaults to one minute）和 core/step.md:165，健康的慢调用会被判失败。
- 拆成三个 provider Step 类（`GeocodeLookup-alpha` 等）属于 rubric 允许的替代写法，不扣分。
- 失败项原因分类：
  - 第 1 项：`agent-slip`。core/channel.md:5 写明并行分支汇合要用 Join。由单独的 waiter 取消并不是问题：3c0027c6 用 Join 的同样结构就判了通过；本 run 失败只是因为用 Channel 代替了 Join。
  - 第 4 项：`agent-slip`。core/channel.md:5 和 core/patterns.md:95-149（Join fork / endBranch，取消型 partial join）。
  - 第 10 项：`agent-slip`。core/step.md:165 写明静默 provider 调用要调高 heartbeat timeout。
- 遵循 core/patterns.md 的 first-win 和取消型 partial join 骨架，并设置 heartbeat timeout，就能避免这 3 项失败。

7/10
