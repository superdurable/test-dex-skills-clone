# 4263ef5c grader notes

- 整体质量高：Go，流程语义全部正确。status 锁 + pending 检查 + Channel 唤醒；manager 等待 Step 用 AnyOf(Channel, 3 天 Timer) 并显式 `HasTimerFired`；director Step 只等 Channel；单一支付 Step 用稳定 reference，14 天重试后进入失败记录 Step。
- 唯一失败：item 0（语言选了 Go，而 rubric 要求未指定语言时选 TypeScript）。
- 没有发现 Dex 规则违规。期限可通过构造函数注入，但默认 3 天，测试用 skip Timer 而不是缩短期限（`controller/controller_test.go:291`），符合 skill。
- rubric 没覆盖的优点：manager 身份在 RPC 内校验，director 身份由 Flow 配置；带 Go 集成测试（`controller/controller_test.go`）；`SubmitClaim` 等首个 Step 完成后才返回；requestId 指纹区分重复与冲突提交。
- rubric 没覆盖的小问题：awaitManagerDecision 在 status 仍为 PENDING_MANAGER 且 Timer 未触发时 ForceFail（`:213-214`），理论上不可达，但让整条 Flow 失败偏重；支付重试耗尽后 recordReimbursementFailure 以 ForceFail 结束 Flow。
- 能避免 item 0 失败的 skill 指引：baseline 中没有。`dex-app-builder/SKILL.md:59`、`:74` 规定 App Builder 默认 Go 后端（仅 Managed Dex App 例外用 TypeScript），与 rubric item 0 冲突。

16/17
