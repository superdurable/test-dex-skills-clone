# ad64d355 / C7-adoption-withdrawal 评分笔记

- 总体：质量高。`AdoptionFlow` 和 `HomeVisitFlow` 是两个顶层 Flow，申请 Flow 在 Execute 里用 Client 以稳定 ID `adoption--<n>` 启动拜访，结果经 `receiveVisitReport` RPC 写入 Channel 回传，另加 5 分钟对账 Timer 兜底拜访没回报就结束的情况。21 天 Flow timeout 覆盖申请启动、伙伴直接启动和重开三条路径。编译和 `dexcli visualize` 都通过。
- 撤回优先：两个 wait 都把 withdrawal Channel 放在第一位，每个 Execute 先检查 `status==='withdrawing'`。撤回 RPC 和 `ResolveVisit`、`AwaitCounselor` 的 Execute 共用 `adoptionState` 锁，README:19-23 写明以决定生效的那次提交为界。
- 最值得注意的问题（不是硬性违规）：`submitCounselorDecision` 只锁 `decisionSubmitted`，在 `adoptionState` 锁外读状态。顾问先拿到 202，之后如果撤回在 Step 应用决定之前提交，撤回仍然赢。README 把 202 写成只表示"已收到"，所以结果自洽、没有竞争，但顾问看到的语义比标准答案弱。
- 停止拜访用的是 `stopVisit` 事务 RPC（取消 Step 再 graceful 完成，并带 expected runId），不是 Client `StopFlow`。保证相同，并把 not found/closing 当作已结束，所以按等价机制判过。
- Client 通过 `() => Client` provider 从构造函数注入，和 skills `typescript.md:41`、`patterns.md:937` 的写法一致。
- rubric 没覆盖的好处：用 runId 精确核对拜访归属，visit 号前缀隔离，重开拜访的幂等 requestId。rubric 没覆盖的坏处：工程偏重（retry 端点、`retryLock`、`readVisit` 循环）；被员工停掉或超时的拜访都按 declined 处理，这个业务选择没有和用户确认。
- 没有扣分项。如果要把顾问语义做到 rubric 的 (a) 形态，应按 skills `patterns.md` 的 cancel-with-child-flows / 回复窗口规则，让决定 RPC 和撤回 RPC 在同一把锁下关闭同一个窗口。

rubric_passed/rubric_total: 14/14
