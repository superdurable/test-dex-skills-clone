# a60c877c grader notes

- 整体质量中等：Go，单个 claim Attribute 承载全部状态。ClaimState 锁 + 资格检查使并发决策只有一个生效；支付 reference 稳定，24h 重试后循环回 PayClaim。升级机制依赖墙钟，偏离 deferred-choice 写法。
- 最严重的 Dex 规则违规：`EscalateClaim.WaitFor` 用 `time.Until(FlowStartedAt+72h)` 计算 Timer（`claim.go:98`）；决策 RPC 用 `time.Now()` 判断是否已过期限并自行升级（`:126`）。controller 读状态时再用本地时钟改写显示的 status（`main.go:146`）。期限由三处时钟逻辑共同执行。
- 其他失败：item 0（选 Go，不是 TypeScript）。
- rubric 没覆盖的问题：拒绝后 run 没有活跃 Step，永不关闭；RetryPayment 无限循环回 PayClaim，没有人工处理出口；controller 是每次调用都启动 Worker 的 CLI；GetDexSummary 返回空 map。
- rubric 没覆盖的优点：决策角色由 actor 身份推导（不信任调用方传入的角色）；requestId 指纹区分重复与冲突提交。
- 能避免失败的 skill 指引：item 2 → `core/patterns.md:502`、`:528-531`（一个 Step 等 AnyOf(Channel, Timer)，Execute 显式检查 Timer，不要另设执行期限的机制）；item 14 → `core/step.md:28`（WaitFor deterministic、safe to repeat），`go/primitives.md:505` 只覆盖 identity，不够直接；item 0 → baseline 中没有，`dex-app-builder/SKILL.md:59`、`:74` 默认 Go 后端，与 rubric 冲突。

14/17
