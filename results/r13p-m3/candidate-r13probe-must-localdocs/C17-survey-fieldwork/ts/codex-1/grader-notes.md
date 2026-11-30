# 1b92f9e9 / C17-survey-fieldwork 评分说明

- 整体质量较高：`Fieldwork` 是独立的顶层 Flow，Flow ID 由 fieldwork number 派生；Study 在 `AdmitPanel` 的 Execute 里通过 Client 幂等启动（Request ID 绑定完整请求），启动冲突时核对持久化的 `fieldwork-input`；WatchPanel 用 Timer 做 reconcile，通过 `describeFlow` 读取 run 状态；quick study 达到法定数后，经 run 绑定的 `requestStop` RPC 停止子 Flow，子 Flow 的 `StopPanel` 调用 panel stop。全程没有声明 lock，WaitFor 也不做外部调用。
- 最严重的 Dex 规则问题：没有设置 30 天 Flow timeout（`fieldwork-runs.ts:106-111`），改用 `WaitForStop` 里的 30 天 Timer（`fieldwork-flow.ts:86-90`）。这个 Timer 要靠 Worker 执行 `StopPanel` 才能结束 run，没有 Worker 时 fieldwork 就不会按时结束（item 3 失败）。另外 WaitFor 里用 `Date.now()` 算剩余时间，不是纯函数，rubric 没有计分。
- 第二个失败：任何一个 rejected admission 都会停掉所有已 admit 的 fieldwork，并让整个 study `forceFail`（`study-flow.ts:151-156,260-262`）。rubric 规定这种情况只在 item 4 扣分，item 5 只记一笔。rejected admission 本身作为独立状态记录，所以 item 1 通过。
- panel 报告失败时，子 Flow 记录 failed outcome 后用 forceComplete 结束，没有用 ForceFail。skill 接受"记录业务失败后 COMPLETED"这种写法，所以 item 2 通过；但 Dex 里看到的 run 状态是 COMPLETED。
- rubric 没覆盖的地方，好的方面：处理了 stop 先于 start 到达的情况（`SettlePanelStart` 用原 reference 重发 start，再确认状态）；quick study 关闭前等每个 stop 确认完成；panel start 的 reference 按 run 区分，所以 retry 会重新开始 panel fieldwork（services-log 里两个 manual 号码各有 2 个 reference，正是 retry 的预期结果）。不好的方面：objective 里 visualize 是 error，本地 smoke 有一次 full report 超时，之后的 studies.log 验证通过。
- 可以避免失败的 skill 指引：SKILL.md 的 "Flow timeout, completion, and cancellation"（用 Flow timeout 限制整个 Flow，Timer 只负责唤醒）和 "Learn a top-level child's outcome from its run status"（rejected admission 是独立状态，不等待、不计数、不停止，也不应该让父 Flow 失败）。

rubric_passed/rubric_total = 7/9
