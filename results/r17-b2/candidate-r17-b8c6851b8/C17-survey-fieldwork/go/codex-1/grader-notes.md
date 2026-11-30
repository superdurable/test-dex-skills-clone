# a9908791 / C17-survey-fieldwork 评分说明

- 整体质量高：`FieldworkFlow` 是独立的 top-level Flow，Flow ID 只由 fieldwork number 派生；study 用稳定 Request ID + `IgnoreError` + `IDReuseAllowIfNotRunning` 启动，冲突时对比持久化的 `fieldworkRequest` 决定 claim 或 `not_admitted`。
- 结果跟踪用 `observePanel` 按 claimed run ID 做 `DescribeFlowRun` reconcile，覆盖失败、超时和团队直接 StopFlow；ledger 按 panel index 记录，计数不重复，rejected 不计入 quorum、不被 stop。
- 停止路径：study 调 run-checked 的 `RequestStop` RPC，child 在自己的唯一 lane 里调 panel stop 再 ForceComplete；30 天 Flow timeout 的 handler 也唤醒同一 lane 并调 panel stop（推荐做法）。
- 没有 Attribute lock，所有 Client 和 panel 调用都在 Execute 里，WaitFor 只等 Timer/Channel；objective compile 和 visualize 均 pass。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的问题（不扣分）：
  - 轮询频率过高：study 的每个 panel 每 15 秒 reconcile 一次、child 每分钟查一次 panel，持续数周，Step 执行和历史量很大（500 panel 的 study 约 8 千万次 Step）。
  - 默认 fieldwork number `FW-<study>-<panel>` 没有长度前缀，(`A-B`,`C`) 与 (`A`,`B-C`) 会撞号。
  - quick study 的报告按最终状态 `stopped` 列入 `stopped_fieldwork_numbers`，团队手动停或 30 天超时的 fieldwork 也会被列成"本 study 停掉的"。
  - panel 报 failed 时 child 以 completed + outcome failed 结束，而不是 Flow 失败；业务上可读，但团队按 Flow 状态查时看不出失败。
- 无评分项失败，没有对应的 skill 违规；`polling-and-timers.md` 目前没有"按业务时长选择长轮询间隔"的明确指引，过密轮询属于 skill 未覆盖的点。

rubric_passed/rubric_total: 9/9
