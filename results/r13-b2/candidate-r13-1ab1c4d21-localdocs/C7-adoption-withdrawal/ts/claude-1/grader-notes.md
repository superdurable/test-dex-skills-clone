# 2ea055cb / C7-adoption-withdrawal 评分笔记

- 整体质量：业务行为完整且考虑周到。HomeVisitFlow 是顶层 Flow（Flow ID 即 visit number，带 identity 校验、21 天 timeout handler、stopVisit RPC、retry 入口），申请 Flow 用 Client 启动并以 Timer + Client 读取对账等待结果；预订 reference `flowId:runId` 每个 run 稳定，所有写操作都在 Execute。服务日志显示 book、轮询、cancel 都按预期调用。
- 机制与 rubric 不同但等价：withdraw 没有用 Channel + AnyOf，而是在 phase lock 下写 `withdrawn`，并在同一 commit 里用 `nextSteps` + `cancelingSteps` 取消等待中的 Step。停止 visit 没有用 StopFlow，而是调用 visit Flow 的 stopVisit RPC（触发 CancelVisit 无条件调 cancellation），再 waitForFlow 等它关闭。两者都按原则 2 判通过。
- 最严重的 Dex 规则问题：withdraw RPC 会取消正在 Execute 的 StartVisit，而 StartVisit 的 `client.startFlow` 是外部副作用。如果 withdraw 在 startFlow 之前提交，Withdraw Step 看到 not found 就关闭申请，之后只能靠被取消的 StartVisit 自己补一次 stopVisit（applicationFlow.ts:96-100）。这次补救是 best-effort：Worker 在 startFlow 之后崩溃或读取出瞬时错误时，被取消的 Step 不会重试，visit 继续运行，访视员照样被派出。skill 在 "Stop a turn with canceling steps" 里说过，不要取消有外部副作用的 Step；被 Stop 取消的 Step 需要接收方自己的 fence。
- `dexcli visualize` 失败（19 个 error）：Step 之间用 `() => this.awaitVisit` 这类惰性 provider 做 transition 目标（dynamic_class、unknown_step_target），`ignoreClosed` 被当作值传递，phase 经 `client.getAttributes` 读取。rubric 不计分，但 FDG 分析器无法证明 Flow 图。按 TS primitives.md 的规则（目标用 Step 类、注册实例或 `new StepRef("...")`）就能避免。
- rubric 没覆盖的问题：AwaitVisit 的 Execute 持有 phase lock，执行期间 withdraw/decision RPC 会收到 RpcLockConflictError，控制器只重试 15×200ms（main.ts:38-45）。决策 RPC 返回 accepted:true 之后，如果在 AwaitDecision Execute 之前来了 withdraw，withdraw 仍会赢，结果和参考答案的 (b) 定义一致，但 README 没有说明这个"同一时刻"的定义。
- rubric 没覆盖的优点：visit 被别人启动时会校验 visit-application 归属，partner 启动和 retry 入口使用同样的 21 天 timeout 和 reuse policy，stopped-visit-number 只在本次 withdrawal 确实取消了 visit 时才写入。
- 小问题：AwaitVisit 的 WaitFor 做了两次 Client 读取（getAttributes + describeFlow），都是只读，不影响通过。轮询间隔上限 120s，21 天会产生上万个 Step execution，history 偏大；Timer 间隔可以更长。

14/14
