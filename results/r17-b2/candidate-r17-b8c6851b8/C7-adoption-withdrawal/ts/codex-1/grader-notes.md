# C7-adoption-withdrawal / d4a255c7 评分笔记

- 总体质量：设计完整、偏重型。没有用 Channel 和 SubFlow，而是用「锁住的 RPC + nextSteps/cancelingSteps + 1 秒 durable 结算窗口」的状态机实现撤回优先；visit Flow 由 Client 顶层启动，绑定确切 runId，用 cooperative `stop` RPC 在 visit Flow 内取消 provider 预订。逻辑基本正确，provider 调用都在 Execute 里，booking reference 每个 run 固定。
- objective：harness 记的 visualize `error` 是环境问题（`typescript_analyzer_failed`，工作区没有 typescript 包），不是源码诊断。我在 scratchpad 用外部 typescript 包重跑，两个 Flow 都是 `valid: true`，没有诊断，所以记为 pass。
- 最严重的 Dex 规则问题：`identity_conflict` 路径上（RouteVisitClaim 走失败分支，`visitRunId` 未设置，adoption.ts:110），如果撤回落在 ApplyVisitResult 的 1 秒结算 Timer 内，withdraw RPC 在 adoption.ts:339 直接返回，不排任何后续 Step；ApplyVisitResult 随后 deadEnd（:191）。结果 Flow 没有活跃 Step，永远不关闭，一直显示 cleanup pending。这是 solution 自己加的路径，不影响题目要求的主路径，所以第 6 项仍判 pass。skill 里「DeadEnd 后没有活跃 Step 的 Flow 会一直开着」那条（core/step.md），如果逐条核对每个 RPC 分支都落在能关闭的 Step 上，就能避免。
- rubric 没覆盖的问题（负面）：双重轮询。visit Flow 每 5 分钟查一次 provider，adoption Flow 另外每 5 分钟 `describeFlow` 一次 visit run，最长 21 天，每个 Flow 会记几千轮 history。其实 visit Flow 可以把结果回报给 application。skill polling-and-timers 里关于 Timer 形态的 history 成本和间隔选择的说明适用于这里。
- rubric 没覆盖的问题（中性）：结算窗口只有 1 秒，非常短，但符合 5(c) 的 durable 业务窗口定义，README 也写清楚了。decide 只返回 pending ack。
- rubric 没覆盖的问题（正面）：booking 状态不确定时，CancelVisit 先 cancel，再用同一 reference 补发 booking，然后再 cancel，把在途 booking 收掉（home-visit.ts:199-203）。21 天超时用 HANDLER 先取消 provider 再关闭。partner 预先启动同一 visit number 时还检查身份。
- 第 3、4、7 项按评分规则 2 以替代机制判 pass（理由里写明了机制）：RPC 在同一个 commit 内用锁、nextSteps 和 cancelingSteps 推进状态，替代 Channel；用 stop RPC 驱动 provider cancel 并等 visit run 关闭，替代 Client `StopFlow`。held 阶段跳过 cancel 是安全的：离开 held 的转换都由 visitState 锁守住，不可能有在途 booking。
- services-log：`applied_more_than_once` 的两组都是 partner visit 先被 cancel、之后用新 run 的新 reference 重新预订（visit team retry），符合服务语义，不是重复副作用。

14/14
