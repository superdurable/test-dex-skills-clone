# 2fe336af / C5-supplier-confirmation 评分备注

- 总体：质量高。单个 `submitAction` RPC + `orderOutcome` 锁实现 reply window（hard cutoff），等待 Step 用 `Wait.anyOf(Timer, decisionWake.forOne())`，Execute 先看 window 已接纳的结果，再显式 `hasTimerFired()` 才走取消分支；fulfilment 只在 confirmed 分支的 Execute 中调用真实服务，参考值为采购单号。services-log 中 5 次 `hand_over` 各自不同 key，没有重复。
- objective：job.json 的 visualize 为 "error"，原因是工作区 `node_modules` 已被清理（`typescript_analyzer_failed`）。我用 `--typescript-compiler` 指向本机 typescript、`--out` 写到 scratchpad 重跑，`valid: true`、无诊断，工作区未改动；因此记为 pass。
- 最严重的 Dex 规则问题（不扣分）：48 小时截止时间由 controller 本地时钟 `Date.now()` 打戳（controller.ts:28），而不是用 Dex 打戳的 Flow start time；WaitFor 里每次用 Worker 时钟 `Date.now()` 重算 Timer 时长（purchase-order-flow.ts:29-32,44）。锚点固定、不随重试移动，按 clock judgment 属于 result-equivalent，只记录。
- rubric 没覆盖的问题：(1) "同一时刻" 定义为 Worker 时钟的同一毫秒，跨 Worker 时钟偏差下不可靠；decline 先被告知 `accepted: true`（202），之后可能被同毫秒的 confirm 覆盖，调用方拿到的答复不完全真实（README 有说明）。(2) `SettleDecline` 为了等这一毫秒，因 Timer 按整秒取整，每个 decline 至少多等约 1 秒，属于过度设计。(3) RPC 与 Execute 之外又把结果写一份到本地 SQLite archive，`recordOutcome` 不一致时抛错，增加了一个失败点。
- rubric 没覆盖的优点：区分 buyer 取消与超时取消；fulfilment 4xx 路由到 `forceFail`；带 Idempotency-Key 且复用已存回执；锁冲突有限次重试。
- 可避免问题的 skill 指引：`dex-app-builder/SKILL.md` Timers 一节和 `core/step.md` 的 Flow start time（用 Context 的 Flow 开始时间做截止锚点）；`control-structures.md` 的 "Arbitrate by business priority" 已给出 Server commit order 定义（第一个提交的答复关窗即可），按它做就不需要毫秒级仲裁和 `SettleDecline`。

13/13
