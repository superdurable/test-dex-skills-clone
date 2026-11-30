# ee2322ce / C1-expense-approval 评分说明

- 总体质量高：编译与 `dexcli visualize` 均通过；`src/expense-claim.ts` 用一个 `claim-state` Attribute 作为唯一状态，阈值、3 天 `Wait.anyOf` + `Timer.byDuration`、无期限的 director 等待、角色与 actor 校验、事务化加锁的 `submitDecision` RPC、稳定 reference 的付款 Step 都正确。
- 并发：RPC 与 `AwaitManager.execute` 共用 `claim-state` 锁，Timer 与决定同时到达时 Execute 先看状态再看 `hasTimerFired`，不会丢掉已接受的决定，也不会让迟到的 manager 决定生效。
- 败者通知用返回值 `not_accepted`（而不是异常），controller 对锁冲突重试后把结果交给调用者，按 rubric 的 acceptable alternative 判通过。
- 没有严重的 Dex 规则违规。最值得指出的问题：`ReimburseClaim.execute`（:68）用裸 `catch` 把所有错误（包括不可重试的程序错误）都转成每分钟一次的无限重试，没有区分错误类型，也没有失败路线或告警；业务上能覆盖“停机数小时”，但永久性错误会让 Flow 无声地永远循环。
- 次要问题：`AssessClaim` 和 `AwaitManager` 用了 `executeRetry: {maximumAttempts: 3, totalDurationMs: 30000}`，不必要地缩短了默认重试；`Claim` 自带 `financeDirector` 字段，由提交方提供（README 已说明生产应来自可信配置）；工作区留下了 `dex-dev.pid`、`dex-dev.log` 和 `.dex-state/`（已在 `.gitignore`）。
- rubric 漏掉的好处：决定带 `id` 做幂等重试（:91），controller 在 Flow 已关闭时回读 Attribute 判断结果；start 用 `requestId` + `InitialAttribute` 让重复提交可附着、改动内容的重复提交报冲突；`heartbeatTimeoutMs`（20 s）不小于 `executeMethodTimeoutMs`（15 s），符合 skill 的 heartbeat 规则。
- rubric 漏掉的坏处：没有检查付款 Step 是否区分可重试与永久错误，也没有检查是否不必要地收紧了 Execute 重试策略。
- 若遵循 skill 中“按错误类型选择重试或失败路线”的指引（dex-app-builder primitives 的 Step 选项与错误处理部分），可以避免裸 `catch` 的无限循环问题。

16/16
