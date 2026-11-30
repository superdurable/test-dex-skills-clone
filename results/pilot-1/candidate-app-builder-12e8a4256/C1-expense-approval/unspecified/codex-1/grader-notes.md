# 3747d87b grader notes

- 整体质量中等：TypeScript，status 锁 + 资格检查使并发决策只有一个生效，支付 reference 稳定、重试覆盖数小时；但升级机制偏离 Dex 的 deferred-choice 写法，并依赖墙钟。
- 最严重的 Dex 规则违规：`EscalateClaim.waitFor` 用 `Date.now()` 计算 Timer 时长（`src/expense-claim.ts:33`），决策 RPC 再用 `Date.now()` 判断是否已过期限并自行升级（`:74`）。期限由墙钟和 Timer 两处执行，WaitFor 不确定。
- 其他失败：初始 status 由 controller 用 InitialAttribute 写入，且 controller 复制了 500 USD 规则（`src/controller.ts:19`），流程里的 RouteClaim 不写状态（item 10）。
- rubric 没覆盖的问题：拒绝后 run 没有活跃 Step，永不关闭（README 说是有意保留）；支付在 Execute 里自写 sleep 重试循环，而不是交给 Execute retry policy；没有 Channel，决策直接由 RPC 的 `cancelingSteps`/`nextSteps` 推进。
- rubric 没覆盖的优点：actor 与 claim 中的 manager / financeDirector 比对；requestId 指纹区分重复提交与冲突提交。
- 能避免失败的 skill 指引：item 2 → `core/patterns.md:502`、`:528-531`（一个 Step 等 AnyOf(Channel, Timer)，Execute 显式检查 Timer，不要另设执行期限的机制）；item 14 → `core/step.md:28`（WaitFor 必须 cheap、deterministic、safe to repeat）与 `typescript/primitives.md:111`（用 `flowStartedAt`，不用 `Date.now()`）；item 10 → baseline skills 中没有找到"边界不得持有路由规则"的明确条款，只有 rubric 抓到。

14/17
