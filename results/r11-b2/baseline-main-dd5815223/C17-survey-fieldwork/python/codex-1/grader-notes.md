# C17-survey-fieldwork / 1dda40f9 评分说明

- 总体质量高：fieldwork 是独立的顶层 `FieldworkFlow`，Flow ID 就是 fieldwork number；study 在 `LaunchPanelFieldwork.execute` 里分批经 Client 启动，`request_id` 绑定完整请求，`FlowAlreadyStartedError` 时比对持久化的 `FIELDWORK_REQUEST`/`FIELDWORK_ORIGIN`，不匹配则记为 `rejection`（独立状态，不计入 quorum、不被 stop）。
- 结果通过 report RPC -> Channel `PANEL_NOTICES` 和 15 分钟 reconcile Timer（`describe_flow` + `read_outcome`）双路记录到 `PANEL_JOBS`，按 fieldwork number 去重，手动 StopFlow、超时、失败都会被记为 ended。
- 30 天用 Flow timeout（`FlowTimeoutPolicy.FAIL`），quick study 达到 quorum 后用子 Flow 的 `stop_fieldwork` RPC 停止剩余 run，再发布报告；报告同时写 Attribute 和完成输出。
- 没有发现严重的 Dex 规则违反：带 RPC 共享锁的 `RecordPanelResult` 不调外部系统或 Client，所有 Client 调用都在无锁 Step；schema 完整。
- 小问题（rubric 未扣分）：全部 admission 被拒时，study 要等第一次 reconcile Timer（最多 15 分钟）才关闭，而不是立即关闭；`ReportFieldwork` 重试 3 次失败后，若 `read_outcome` 不能读已关闭 run，一个成功完成的 fieldwork 可能被 reconcile 记成 failed（应改用 `wait_for_flow` 读完成输出或 `get_attributes` 读 `FIELDWORK_OUTCOME`）。
- dexcli visualize 警告 `lock_requirement_not_declared`：`FIELDWORK_OUTCOME` 被 RPC 和 Step 在同一把锁下写入，可声明 `writes_require_lock` 让工具可证明；不影响正确性。
- rubric 没覆盖的优点：controller 提供 retry（`ALLOW_IF_PREVIOUS_FAILED`，拒绝活跃 run）、stop、lookup；study 生成的编号带保留前缀，防止与独立 fieldwork 冲突。
- 若遵循 skill 中 "child jobs with their own identity" 关于"无 admitted 子任务时立即关闭"和"从子 Flow 已存储状态 reconcile"的指引，可避免上述两个小问题。

9/9
