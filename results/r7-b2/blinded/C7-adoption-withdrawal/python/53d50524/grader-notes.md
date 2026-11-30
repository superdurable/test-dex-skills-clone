# C7-adoption-withdrawal / 53d50524 评分笔记

- 总体：质量较高。HomeVisit 与 AdoptionApplication 是两个顶层 Flow，注册在同一 Registry；申请用稳定的 `visit_id` + 完整请求派生的 `request_id` 启动 visit，`ignore_already_started` 让伙伴收容所和申请对同一 visit 的启动幂等；visit 带 21 天 Flow timeout（`visit_options`，两个入口共用）。
- 设计与参考不同：用一个共享 `WAKE` Channel + 带锁的 `ApplicationState` 标志位 + `ArbitrateApplication` 统一仲裁，取代 `AnyOf(withdrawal, SubFlow)` / `AnyOf(withdrawal, decision)`。仲裁在 APP 锁内先检查 `withdrawal_pending`，同一观察内撤回必胜，保证等价，因此第 3、5、7 项按等价机制判过。
- visit 结果靠 Timer reconcile（`describe_flow` + 读 `VISIT_RESULT` Attribute）拿到，没有子 Flow 回报 RPC；这与 skill `core/flow.md` "Child jobs with their own identity" 明确允许的 "parent polls its terminal state" 一致，也自然覆盖了超时和被他人停止的情况。
- 停 visit 在 `StopHomeVisit` 的 Execute 中，不加锁，正确把 not-active/closing 当作已停止；锁只用于短提交（Claim/Arbitrate/Record/Close），符合 "Locks cover short commits only"。
- 最严重的问题（非规则违反，属设计代价）：reconcile Timer 只有 10 秒，一个 21 天的 visit 会产生约 18 万轮 Await→Arbitrate→Check，约 50 万次 Step 执行写入 history。skill 的 Polling 说明已提示 Timer 循环"每轮记入 history、较重"，应选分钟或小时级间隔，或让 visit 通过 RPC 回报、Timer 只做低频兜底。
- 次要：visit 进行的 3 周里 status 一直是 `starting_visit`，没有 `visiting`（`ClaimHomeVisit` 只设 `visit_owned`），对员工展示略有误导；按"每个阶段有不同 status"判过。
- 次要：`StartHomeVisit` 遇到 FlowAlreadyStartedError（同号不同请求）直接按 `unavailable` 拒绝申请，业务上偏激进但 README 已说明。
- rubric 遗漏：没有考察 reconcile 间隔和 history 体量；也没有考察伙伴直接启动入口与申请启动是否共享 Request ID（本解做对了，值得加分但 rubric 不计）。
- 若遵循 skill `references/core/patterns.md#polling` 关于 Timer 轮询代价的提示，就能避免 10 秒间隔的问题；`flow.md` 的 report RPC + Channel 变体可把 visit 结果的延迟和 history 都降下来。

rubric_passed/rubric_total: 14/14
