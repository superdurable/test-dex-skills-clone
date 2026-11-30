# 1eda1ef5 / C7-adoption-withdrawal 评分笔记

- 整体质量高：选了 rubric 认可的替代方案（Step 里用 Client 以稳定 ID `visit-<app#>` 启动 `HomeVisitFlow`，visit 通过 `record_visit_result` RPC 把结果发回 `VISIT_RESULT` Channel），另外每小时用一个 reconcile Timer 兜底。compile 和 visualize 都通过。
- 竞态处理比参考答案更严：withdraw RPC 和做决定的 Step 共用 `STATUS` lock，Execute 先检查 `STATUS==withdrawn`。所以即使 reconcile Timer 先被选中，或 withdrawal 在选中后才 commit，withdrawal 仍然赢。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`StartVisit`（application_flow.py:71）在没有 lock 的情况下重试时，如果读到 `WITHDRAWN` 就直接 `graceful_complete`。假如第一次 attempt 的 `start_flow` 已经成功、但 commit 前失败，期间申请人又撤回了，这次已启动的 visit 就不会被停，会一直跑到 21 天，可能真的派出 visitor。skill 写了“Execute may retry”，按它的要求，任何已经产生外部副作用的 Execute 重试时都要能处理副作用已发生的情况。用 SubFlow Condition（启动和 wait 一起 commit），或者在这个分支也调用 `stop_flow`，都能避免这个问题。
- 次要问题：visit 的 Flow timeout 是 21 天 + 1 小时（application_flow.py:82）。正常路径靠 ConductVisit 的 21 天 method timeout 结束，硬上限比需求多 1 小时，所以给了 pass，但这是一个可以讨论的点。
- 次要问题：`Gateway` 是带可变公开字段的 holder（app.py:23,37），其中 `application_flow` 也是构造之后才赋值。skill 认可“late-bound provider”的写法，参考答案也用 holder，所以第 4 项给了 pass；但用 `Callable[[], AsyncClient]` 当 provider 更符合 constructor injection 的规则。
- 次要问题：`StopVisit` 和加锁 Step 的重试是有上限的（最多 5 次或 3 次），全部失败后 Flow 会失败，visit 不会被停。visualize 对 `status` 和 `decision-reason` 报了 `lock_requirement_not_declared`，原因是没有声明 `writes_require_lock`。
- rubric 漏掉的加分点：partner 直接启动的 visit 也套用了同一个时间上限；visit team 可以按 visit number 停止 visit；`decide_application` 拒绝重复提交和非等待状态下的提交；controller 遇到 RPC lock 冲突会有界重试。
- rubric 漏掉的扣分点：上面说的 `StartVisit` 重试后 visit 成为孤儿的路径；每小时一次的 reconcile 会让历史在 21 天里多出几百个 Step。

rubric_passed/rubric_total = 14/14
