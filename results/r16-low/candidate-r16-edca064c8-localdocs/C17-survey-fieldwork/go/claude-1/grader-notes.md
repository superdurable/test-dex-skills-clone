# C17 grader notes (run 23f7ed1d)

- 整体质量高：`FieldworkFlow` 以 fieldwork number 为 Flow ID，`StudyFlow` 用稳定 Request ID + `IgnoreError` 幂等启动，按持久化的 `fieldwork-request` Attribute 比对业务身份决定是否 admit，not-admitted 单独记录、不计数、不停止。
- 结果跟踪走 reconcile 读（`DescribeFlow` + `GetAttributes`），能覆盖团队 `StopFlow`、超时、无结果关闭等不报告的终态；quick study 的 `min(ceil(n/2), admitted)` 判定正确。
- 停止路径：study 调子 Flow 的 `StopFieldwork` RPC，子 Flow 的 `stopPanelFieldwork` 调 panel stop，满足"停止付费"；30 天用 Flow timeout + timeout handler（先停 panel 再 ForceComplete）。
- 未发现严重 Dex 规则违反：WaitFor 只用 Timer，panel 调用都在 Execute，未声明 lock，Attribute 都在 persistence schema。
- 小问题（rubric 未覆盖）：fieldwork 面板失败时 Flow 以 GracefulComplete + Outcome failed 结束，而不是 Flow 失败，团队在 Dex 状态上看到 completed；item 2 按业务行为判 pass。
- 小问题：closing 阶段每次轮询都会重新调用 `StopFieldwork`，该 RPC 会 CancelSteps 掉正在执行的 `stopPanelFieldwork` 再重建，轮询间隔短于 stop 调用时可能反复重做（不丢失效果，panel stop 幂等）。
- 小问题：`awaitPanelFieldwork` 6 小时内 panel 查询一直失败就停掉 fieldwork 记为 failed，业务上较激进；rubric 未评分。
- 客观结果：compile pass；`dexcli visualize` 失败只因缺 `GetDexDisplay`/`GetDexSummary`（未要求 UI），另有 `stopPanelFieldwork` 不可达和 group 形状两个 warning；遵循 skill 中 FDG/Dex Web view RPC 与"每个 group 只做一件事"的指引可避免。
- 服务日志：FW-T5 有两个 reference 各 applied 一次，对应 agent 自测的"停止后 retry 新 run"，属于设计允许的新 start，不是重复执行。

rubric_passed/rubric_total: 9/9
