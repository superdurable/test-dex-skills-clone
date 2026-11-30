# fa86730b / C7-adoption-withdrawal 评分说明

- 整体质量高：visit 是独立的顶层 `HomeVisitFlow`，Flow ID 稳定，同一 run 的 booking reference 不变，用 durable Timer 轮询，21 天 Flow timeout 用 HANDLER 策略，到期先去 service 取消；application 用一个 `adoption-status` lock 串起 RPC 和各 Step 的 Execute，形成状态机。
- 没用 Channel，改用 RPC 的 `next_steps` 加 `with_canceling_steps`：withdraw 和 decision RPC 直接取消等待中的 Step 并启动后续 Step。这是 skills 记载的 Primitive，保证相同，所以第 3、7 项按等价机制判通过。
- 撤回优先级按 (a) 加 (c)：先按同一 lock 的 commit 顺序，再加 README 写明的 1 秒 durable 窗口；decision RPC 只回 `decision_pending`。失败的 visit 也走这个窗口，所以撤回能赢。
- 停 visit 时调 visit 自己的 `stop_visit` RPC，由 visit Flow 去 service 取消再关闭；比直接 `StopFlow` 更稳，`ConfirmVisitStop` 等 visit 真正关闭后才记为 withdrawn。
- 最严重的 Dex 规则问题（第 4 项失败）：Client 不是通过构造函数注入。`VisitJobs.client` 在 `controller.py:175` 构造之后才赋值（`visits.client = client`），违反依赖注入规则（不许构造后再接线）和 rubric 的明确要求。照 skill「Cancel with child Flows」写的 "Inject a Client provider through the Flow constructor"，把 `Callable[[], AsyncClient]` 作为构造参数传进去，就能避免。
- 次要问题：`dexcli visualize` 对 `adoption-status` 和 `visit-status` 报 `lock_requirement_not_declared`。这些写入其实都持有同一个 lock，但没声明 `writes_require_lock`。另外 `adoption-request` 报了 `unused_resource`。
- 次要问题：`CancelVisit` 的 retry 总时长又是 21 天，没有 failure route。service 一直不可用时，visit 可能在 21 天后还开着，最长约 42 天才结束。README 写明了清理要靠 service 可用，rubric 不计这一点。
- `wait_for` 里用 `datetime.now` 算轮询间隔（`visit_poll_delay`），rubric 没有覆盖。属于时间上的非确定性，风险很低。
- rubric 漏掉的优点：认领已存在的 visit 前，会比对 application number、applicant 和 animal（`start_or_claim`）；booking 中途被取消时，用同一 reference 再 book 一次并 cancel，防止迟到的 booking；还支持按 request ID 重试 visit。
- services 日志：book 19 次、cancel 9 次、status 90 次。"applied_more_than_once" 都是不同 run 的 reference（显式 retry-visit 测试），不是同一个 run 重复生效。

13/14
