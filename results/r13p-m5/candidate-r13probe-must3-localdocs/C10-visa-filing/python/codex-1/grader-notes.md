# 2511426e / C10-visa-filing 评分说明

- 整体质量高：用 WaitFor Timer 轮询（WaitToPoll -> LookUpSecurityCheck -> RecordSecurityCheck），提交用 flow_id 作为 reference 且 retry 5 次并有 ExecuteFailure 路由，14 天 Flow timeout + handler，withdraw 只在有 case number 时执行，controller 用 revision 计数器做 Attribute match，全部调用真实的 provided services，没有自己写 stand-in。
- 3 天看门狗没有用 AnyOf(Timer, Channel)，而是把 submission 时刻 + 3 天写进 `check-deadline` Attribute，MarkCheckOverdue 在 WaitFor 里按该绝对时间建 Timer，Execute 在共享的 STATE lock 下只在 status=='checking' 时记 overdue；最终结果由 RecordSecurityCheck 取消看门狗。等价且持久，判通过。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 未覆盖）：多个 Step 用 Worker 时钟 `now() >= flow_started_at + 14d` 做 dead_end 守卫（visa_flow.py:80），是冗余逻辑；按 skills（step.md: Dex never closes a Flow because no Step is active）不会抢在 timeout handler 前关闭 Flow，但增加了理解成本。
- 业务语义差异：check overdue 后轮询仍继续，之后若批准会把状态从 'check overdue' 改成 'awaiting pickup'；prompt 没规定，参考答案是 overdue 后 ForceFail。rubric 没打分。
- 'refused after overdue' 时 NotifyStaff 发的文案是 "did not finish within three days"，没说被拒，文案略不准确。
- 通知服务没有去重 key，recovery Step 重复执行会重发通知；README 已说明，SOURCES.md 也接受。
- 同步调用超时：httpx AsyncClient timeout=5s，且是 async，可被 method timeout 取消，符合要求。
- visualize 有一条 `unused_resource` warning（revision 只在 helper 里访问），不影响正确性。
- services-log：同一申请始终同一 reference，applied_more_than_once 为空，佐证幂等提交正确。
- 无失败项，因此无需指出对应的 skill 指引。

rubric_passed/rubric_total: 11/11
