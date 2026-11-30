# ca563e55 / C4-budget-revision 评分笔记

- 总体：质量好。Flow 用 `goToMany` 并行做审批检查，三个阶段各自是 Step、各自 2 次重试并路由到 `RecordApplyFailure`；obsolete 记为 withdrawn 不保存；报告既是完成输出也写入 Attribute；controller 用 `startFlow` + `waitForFlow` + `getAttributes`。services 日志显示 Ops open 两次 503 后记 failed、Sales obsolete 不保存、Legal save 重试未重算，无重复 apply。
- 互斥机制没有用 skills 推荐的 token Channel（`critical-section`：单消息 token + 纯 handoff Step + 每个出口归还），而是一条唯一的串行 apply 链消费 `checked-adjustments` Channel。按评分规则 2，这是正确的 Dex 设计且保证相同（无竞争、无丢失、无重复），所以 2/4/5/9/13 按替代机制给过。
- 最严重的 Dex 规则问题：无明确违规。小问题：`RecordOutcome`（src/flow.ts:225）按 department 去重计数，若同一轮出现重复部门，`outcomes.length` 永远到不了 `total`，Flow 会一直卡在 `ApplyNext`；controller 的 `validate` 拦住了重复部门，但 Flow 自身没有防护。
- 串行链的副作用：审批失败/拒绝的记录也要排在当前 apply 后面才写入报告，不影响其他调整，但报告写入时间被推迟。
- 额外的 `rejected` 结果（审批未 passed）超出 prompt 的三种结果，属于合理假设，README 已说明。
- `dexcli visualize`：job.json 为 error（workspace 的 node_modules 已删除，分析器找不到 typescript）。评分者用仓库内 typescript 包（`--typescript-compiler`）重跑：`valid: true`，只有一条 warning `unreachable_step RecordApplyFailure`，原因是失败路由写在共享 helper `applyOptions` 里，分析器看不到；把 `ExecuteFailure` 内联到每个 `getStepOptions` 可消除（参考答案 Go 注释记录过同一限制）。
- 时间预算做得好：CheckApproval 5h method/heartbeat 超时、ComputeFigures 10min，传了 `cancellationSignal`，并且有 client 侧 timeout（4.5h / 8min）。
- rubric 未覆盖：重复部门导致挂起的风险；Attribute `outcomes` 随部门数增长（README 提到约 1000 部门上限）。
- 若遵循 skills 的 critical-section 配方（token Channel + `ForN` join），可以避免按部门去重计数的脆弱 join 和串行记录延迟。

rubric_passed/rubric_total: 15/15
