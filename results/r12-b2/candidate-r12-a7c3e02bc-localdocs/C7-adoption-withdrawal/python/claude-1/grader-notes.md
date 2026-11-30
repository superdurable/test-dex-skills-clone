# 62f37283 C7-adoption-withdrawal 评分笔记

- 整体质量高。`HomeVisitFlow` 是独立的顶层 Flow，Flow ID 是确定的 `visit-<application>`。结果走两条路回到申请：`report_visit_result` RPC 发 Channel，加上每日 reconcile Timer 读子 Flow 的终态。这是 rubric 认可的替代设计。所有启动方都经过 `start_home_visit`，统一设 21 天 Flow timeout 和 `handle_timeout`。compile 和 visualize 都通过，只有 lock warning。
- 优先级：withdraw RPC 持 `STATE` lock，在同一个 commit 里写 `withdrawn` 并 publish。每个做决定的 Execute 都先检查 `STATE`。即使 Timer 按 canonical order 赢得 AnyOf，withdrawal 也照样胜出。按定义 (b) 判为通过。
- 最严重的 Dex 规则问题（窄窗口）：`StartHomeVisit.execute`（application_flow.py:115-129）先查 `STATE`，再 `start_flow`，最后写 `VISIT_NUMBER`。如果第一次尝试已经启动了 visit 但没有 commit，重试前又进来一个 withdrawal，重试会直接 `go_to(CloseWithdrawn)`。这时 `VISIT_NUMBER` 为空，visit 不会被 stop，visitor 照样会被派出。号码是确定的，修法很简单：`CloseWithdrawn` 一律 stop `visit_number_for(flow_id)`。这违反 skill「Step 是一个 recovery boundary，其外部副作用必须幂等、重试结果一致」（dex-app-builder/SKILL.md:161）。
- 次要问题：`decide` 返回 `accepted=True, "recorded"`，但之后才到的 withdrawal 在 `AwaitCounselor` commit 前仍然会胜出。README 明确写了这一点，但回执容易误导 counselor。这个窗口比参考设计（Dex observation 之前）更宽，延伸到了 Execute commit。
- 次要问题：visit 已经结束、结果还没记录时如果撤回，`CloseWithdrawn` 仍会写 `STOPPED_VISIT_NUMBER`，可实际上没有停掉任何东西。README 说"只在 visit 仍在进行时设置"，与代码不符。
- rubric 没覆盖的优点：用了 SKILL.md:314 的 reconcile Timer，覆盖子 Flow 没报告就结束的情况；controller 对 `RpcLockConflictError` 做了有界重试；所有锁内 Step 都不做外部调用，符合 SKILL.md:302。
- rubric 没覆盖的缺点：上面那个 Execute 重试幂等漏洞，rubric 第 4 项只看主路径，查不出来。`ClientHolder.set` 是构造后再赋值，和参考答案相同，所以不扣分。
- 14/14
