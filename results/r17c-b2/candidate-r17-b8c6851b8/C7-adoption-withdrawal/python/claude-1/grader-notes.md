# C7-adoption-withdrawal / 9684f8eb 评分说明

- 整体质量较高：`HomeVisitFlow` 是独立 Flow，由 Client 以稳定 Flow ID `HV-<application>` 和 `request_id` 启动，21 天 Flow timeout 加 `HANDLER` 策略，超时时也在服务端取消；预订 reference 为 `flow_id:run_id`，重试不变；服务日志无重复生效、无多 reference。
- 撤回优先级用 5(a) 变体：`withdraw`、`decide` 和 `ApplyVisit` 都在 `STATUS` lock 下检查并写入结果，`AwaitProgress` 按已定的 `STATUS` 路由；README 写明按提交顺序判定。共用一个 `WAKE` Channel 而不是分开的撤回和决定 Channel，按评分原则 2 视为等价设计。
- 撤回时 `CleanupWithdrawal` 在 Execute 中按 run ID `stop_flow`（`FlowNotActiveOrNotFoundError`/`FlowClosingError` 视为已停），再无条件调用服务取消，然后关闭申请，符合要求。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，7 个 Step 都缺少 `dex:group` 和 `dex:explanation` 指令（14 个 error）。rubric 没有为此设项。遵循 `dex-app-builder/references/core/cli.md` 和 `fdg-authoring.md` 中“每个本地 Step 带一个 `dex:group` 和一个 `dex:explanation`”的要求即可避免。
- rubric 未覆盖的问题：轮询间隔默认 30 秒（`ADOPTION_POLL_SECONDS`），申请 Flow 和访视 Flow 各自轮询，3 周访视会产生数万次 Timer 和状态查询，history 膨胀；参考答案用 6 小时。申请端用 Timer + `describe_flow` 轮询子 Flow 状态，而不是让访视结果通过 Channel 推回或用 SubFlow Condition，延迟和成本都更高。
- 小问题：访视已结束（status 仍为 `home_visit`，尚未被 `CheckVisit` 发现）时撤回，仍会把访视号记为 `stopped-visit-number`，员工看到的“已停止访视”并不准确；访视开始前撤回也会记录一个从未启动的访视号。
- 优点（rubric 未计分）：直接启动路径（合作收容所）同样设置 21 天上限；`FlowAlreadyStartedError` 时核对访视归属，避免误认别人的访视；controller 处理 RPC lock 冲突重试和已关闭 Flow。

rubric_passed/rubric_total: 14/14
