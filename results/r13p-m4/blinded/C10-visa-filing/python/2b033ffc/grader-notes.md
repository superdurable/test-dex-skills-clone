# C10-visa-filing / 2b033ffc 评分笔记

- 总体质量高：单个 `VisaApplicationFlow`，提交走 Execute + 5 次重试 + `ExecuteFailure` 恢复路由；状态查询用 WaitFor Timer 形态，查询错误作为正常分支；14 天用 Flow timeout + `handle_timeout`，并取消在跑的 Step 后撤回 case、通知旅客；controller 用 `application-revision` 做 `wait_for_attribute_match`，看到的状态都来自 Attribute。所有调用都打到提供的服务，`services-summary.json` 中没有重复生效或多 reference。
- 最严重的 Dex 规则问题：没有明显违规。最接近的风险在 item 4：3 天截止时间用 Worker 时钟 `datetime.now()` 算出并存在 Attribute 里（`visa_flow.py:94`），再在每轮 WaitFor 里把 Timer 截到剩余时长（`visa_flow.py:143-149`），没有用独立的 deadline watchdog。skill 的 polling-and-timers.md 写明「Computing the next round's Timer from a stored deadline does not cover that retrying round」。本方案把查询错误转成正常分支（`visa_flow.py:158-162`），所以只有 Worker 崩溃或 method timeout 才会进入重试轮，保证与 watchdog 基本等价，按规则 2 判 pass；这是边界判断。
- rubric 没覆盖的优点：提交 Step 持有 `application-state` 锁，timeout handler 也取这把锁，在途提交返回的 case number 一定被 handler 看到并撤回；pickup RPC 与 handler 共用 `selected-slot` 锁，截止前已选的 slot 视为完成（`visa_flow.py:319-322`）。
- rubric 没覆盖的弱点：overdue 之后继续轮询，后来的 approved 会覆盖 `check overdue`（业务上可接受，但与参考的 ForceFail 不同）；`NotifyCheckOverdue` 5 次失败后静默回到轮询，staff 通知可能丢失；过期清理 Step（`WithdrawExpiredCase` 等）写 `application-state` 时不带锁，因其他 Step 已被取消，当前不构成竞态；Step 和 RPC 里用 Worker 时钟比较 14 天（`before_expiration`），属于冗余防护。
- 时间界限：每次服务调用用 `asyncio.timeout(8)` 包住 async httpx，可被取消，符合 item 2；无需额外客户端超时。
- visualize 的两个 warning：`selected-slot` 的 lock 提示（RPC 已声明 `lock_attributes`，属保守提示）和 `application-revision` unused（通过 `record()` 间接访问），均不影响正确性。
- 若要更稳：按 skill 的 Deadline watchdog（Join 分支 + `AnyOf(Timer(3 days), branch result)`）实现 3 天截止，可消除对「轮次不会重试」这一前提的依赖。

11/11
