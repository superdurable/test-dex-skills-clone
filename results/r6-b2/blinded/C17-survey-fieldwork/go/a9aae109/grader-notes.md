# C17 a9aae109 评分笔记

- 总体质量：高。采用 skill 中 "Child jobs with their own identity" 的顶层子 Flow 设计：`FieldworkFlow` 以 fieldwork number 为稳定 Flow ID，由 Step 通过注入的 Client 启动（稳定 Request ID + IDReuseDisallow + ignore already started），通过 study 的 `ReportFieldwork` RPC -> `FieldworkReports` Channel 持久回报，外加 6 小时 reconcile Timer 读取被外部 StopFlow 的静默子 Flow。30 天 Flow timeout + `HandleTimeout` 上报失败；panel 轮询用 Polling pattern（单个长 Execute + heartbeat）。
- 全量 study 收齐所有记录才关闭，失败的 fieldwork 列为失败；quick study 在 ceil(n/2) 时进入 `stopRemainingFieldwork` 逐个 CancelFlow，刚好已结束的列为 ended，重试幂等。controller 覆盖 start/lookup/stop/retry/report。
- 最严重的 Dex 规则问题（轻微）：`FieldworkFlow.BindStudy`（fieldwork.go:38, app.go:29）是构造后注入，违背 go.md "Inject business services through Flow constructors" 的构造注入规则；只用于引用 study 的 RPC 方法，可改为在构造时传入或用 RPC 名称。
- 次要问题：`RetryFieldwork` 以同一 Flow ID + IDReuseAllowIfPreviousFailed 重试，skill 建议每次业务尝试用新的子 Flow ID（DescribeFlow 只看最新 run）；但需求明确要求"按 fieldwork number 重试"，且重试已与 study 解绑，影响有限。`var _ = fmt.Sprintf`（fieldwork.go:342）是无用代码。`runPanelFieldwork` 在 sleep 外加了 `select ctx.Done()`（fieldwork.go:208-212），与 Polling pattern "用普通 sleep，不加取消 select" 不一致，但无害。
- rubric 未覆盖：没有写真实 Dex Server 集成测试（SKILL.md:288 要求），README 声称手工在 `dexcli dev` 上验证过；study 自身有 45 天 TimeoutFail，超时时报告丢失（边界情况）。
- rubric 对顶层子 Flow 设计的 item 4-6 判定依据了"不同机制满足同等保证"的规则：Channel 收集替代 AllOf，单 Step 逐个 StopFlow 替代每 panel 一条 close 消息。
- 若遵循 go.md 构造注入指引与 flow.md "Give each business attempt its own child Flow ID"，可避免上述轻微问题。

9/9
