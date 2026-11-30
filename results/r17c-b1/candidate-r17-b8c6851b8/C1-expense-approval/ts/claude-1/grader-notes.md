# 22b15f7a C1-expense-approval 评分说明

- 整体质量高。阈值分支、`AnyOf`(Channel + 3 天 Timer) 加上 `hasTimerFired` 的升级、无期限的 director 等待、决策 RPC 在 claim lock 下原子地"检查并设 decided"、按角色拒绝、稳定的 payroll reference、30 天 retry 加 `RecordPaymentFailure` 失败路由，这些都正确。
- 加分点：Timer 和决策竞争时由共享的 executeLock 裁决，已接受的决策仍然有效；controller 对 lock conflict 用稳定的 requestId 重试；manager 身份会校验。services log 中 C4 `timeout_after_apply` 后返回 duplicate，C5 两次 `unavailable` 后成功，没有重复付款。
- 最严重的 Dex 规则问题（rubric 不计分）是 `dexcli visualize` 失败。harness 报告 `error`，没有输出，原因是 workspace 里没有 node_modules。我在 scratchpad 的副本中 `npm ci` 后重跑（未改动 workspace），dexcli v1.48.1 返回 `valid:false`，有阻断 diagnostics：
  - `decideClaim` 通过 `reject()` helper 返回 RPCResult，报 `hidden_dex_decision`（`src/claim-flow.ts:223,224,226,231`）；
  - 用三元表达式选 Channel 再 publish，报 `dynamic_resource_access`（line 238）。
- README 自己承认没跑 visualize。如果遵守 `SKILL.md:496`（handoff 前修掉所有 visualize error），以及 `references/fdg-authoring.md:252` 和 `references/typescript/typescript.md:192`（直接返回 Dex decision），这个问题就能避免。
- 次要问题：
  - line 219 用 `state: undefined as never` 绕过类型，返回了 undefined 的 state；
  - `get()` 同时 catch 了 `FlowNotActiveOrNotFoundError`，与 `references/core/client.md:52` 的"缺失 Flow 只返回 Flow not found"不一致；
  - payroll 的 4xx 也会被重试 30 天。
- rubric 没覆盖到的：visualize 失败不影响任何 rubric 项；Flow 结束时一律用 `deadEnd()` 让 run 保持打开以便读状态，这是可接受的设计，但 run 不会关闭。
- 第 0 项只适用于 unspecified 变体，本 run 是 ts，不计分。
16/16
