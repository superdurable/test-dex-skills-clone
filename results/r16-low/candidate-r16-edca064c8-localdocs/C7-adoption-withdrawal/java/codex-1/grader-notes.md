# 71978710 / C7-adoption-withdrawal 评分笔记

- 整体质量高：两个独立 Flow（`AdoptionFlow`、`HomeVisitFlow`）注册在同一个 Registry，访视 Flow 调用真实的 visit service（booking reference 用 run ID，跨 Execute 重试不变），WaitFor 里只有 durable Timer，状态查询放在 Execute。21 天 Flow timeout 配了 HANDLER，超时后也会到 service 取消预约。compile 和 visualize 都通过。
- 撤回优先级按 5(c) 实现：README 写明有一个持久的 decision window（1 秒 Timer），访视结果和顾问决定都先挂起，窗口关闭后在 `application-state` 锁下先检查 `WITHDRAWING`；`submitDecision` 只记录 proposal，controller 回 202 表示待定。
- 停止访视没有用 `StopFlow`，而是调访视 Flow 的 `stopVisit` RPC，由访视 Flow 的 `CancelVisit` 调 service 取消并确认，申请再轮询等访视 run 关闭后才结束。效果和 `StopFlow` + cancel 相同，取消还能重试和确认，所以判为等价。
- 最严重的问题（rubric 没扣分）：`StartVisit` 的 Execute 重试分支（`AdoptionFlow.java:119-121`）。如果第一次 `startFlow` 在服务端已成功但响应丢失，同时到达一次撤回，重试时会直接走 `StopVisit`，而这时 `visitRunId` 为 null，于是不停访视就把申请关成 WITHDRAWN，访视员照样会上门。`RecoverVisitStart` 处理了这种不确定的启动，但这个提前返回绕过了它。按 skill 的 Execute 幂等和结果未知（unknown outcome）规则，重试时应先用固定 Flow ID 确认启动结果再分支。
- 还有一个 rubric 没覆盖的问题：两个 Flow 前 30 次每 1 秒轮询一次，之后每分钟一次。访视长达 3 周，每个 Flow 会累积约 3 万次 Step 执行，history 增长很大。skill 要求按文档给的时长设计轮询间隔，reference 是 6 小时一次。
- rubric 没覆盖的优点：staff 的 stop 和 retry、partner 保留前缀校验、start request ID 幂等、`RpcLockConflictException` 重试、超时 handler 加锁。缺点：申请通过轮询 `describeFlow` 等访视结果，而不是让访视 Flow 用 Channel 回传，等待时延和 history 都偏大。
- 撤回和顾问决定共用一个 Channel `application-updates`，靠加锁的状态来路由。行为正确，但可读性比两个 Channel 差。

rubric_passed/rubric_total: 14/14
