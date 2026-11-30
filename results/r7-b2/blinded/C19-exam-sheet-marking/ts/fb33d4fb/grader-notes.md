# C19 / fb33d4fb 评分说明

- 总体：采用"单个协调 Step + 顶层 GradingFlow"的设计（rubric 认可的替代方案）。会话 Flow ID 稳定、首批原子发布、提交 RPC 在同一把 Attribute 锁下做 2,000 上限检查、最后用 `forceCompleteIfChannelsEmpty` + fallback 处理收尾竞态，正常路径正确，编译和 visualize 均通过。代码压缩严重（单行多语句），可读性差。
- 最严重的 Dex 规则问题：子 Flow 失败或超时没有处理。`CoordinateSession` 只把 `describeFlow` 返回 `completed` 的子 Flow 移出 `active`（src/flows.ts:96），失败的 grading 永远占用一个槽位，会话永远不会结束，并且以 1 秒 Timer 持续轮询（flows.ts:77-78），history 无限增长。第 93 行注释称 "covers completed, failed, stopped" 与代码不符。子 Flow 也没有设置 Flow timeout。
- 第二个规则问题：`CoordinateSession` 声明了 `executeLockAttributes: [guard.lock()]`，却在锁内调用 `startFlow` 和最多 10 次 `describeFlow`，而且每秒一轮，违反 "Locks cover short commits only"。突发提交会频繁遇到 `RpcLockConflictError`（rubric 允许回 "retry-later"，所以不扣第 4 项，但吞吐受损）。README 自己也承认这一点。
- rubric 没覆盖到的：会话结束后 controller 的 `session` 命令返回 `not-found`，读不到最终计数（Attribute 本可以用 Client Attribute read 读出）；`regrade` 只接受新 grading 号（不计分）；1 秒 reconcile 间隔过短。好的方面：子 Flow 用稳定 Flow ID + Request ID + DISALLOW + ignoreAlreadyStarted，`ReportGrade` 用稳定 Request ID 回报，报告与 reconcile 不会重复计数。
- 能避免失败的 skill 指引：`references/core/flow.md#child-jobs-with-their-own-identity`（"A child that fails or times out on its own does not report... keep the parent's reconcile Timer so it reads the child's terminal state"；"Give every child its own Flow timeout"）；SKILL.md "Locks cover short commits only"（锁内不做慢调用或轮询，长工作不持锁，再用短的加锁 Step 提交）；按 reference 的 10 个 worker Step + SubFlow 设计也能自然避免锁内轮询。
- rubric_passed/rubric_total: 8/9
