# 7d4393d6 / C7-adoption-withdrawal 评分笔记

- 总体质量：高。visit 是独立顶层 `HomeVisitFlow`，由 Client 用稳定 ID `HV-<n>` 启动并带 21 天 Flow timeout；结果通过 `reportVisit` RPC 发到 `visit-reports` Channel，并有 5 分钟 reconcile Timer 兜底，属于 rubric 允许的替代设计。compile 和 visualize 都通过。
- 撤回与决定共用一个 `application-wake` Channel，状态写进 `application-record` Attribute，在带锁的 `ArbitrateVisit`/`DecideApplication` Execute 里先查 `withdrawing`。这是"wake-up Channel 加锁内仲裁"，撤回在任何同一快照内都能赢，保证等价，所以第 3、5、7 项判通过。
- 停止 visit 用的是 `stopVisit` RPC（协作式停止：在锁内提交 `stopped`，visit 自己结束），不是 Client `StopFlow`。提交 stop 后 visit 不再调用服务，保证等价，第 4 项判通过；closed 的 visit 由 snapshot RPC `getVisitRecord` 识别为 already-ended，符合 retained closed run 可读的规则。
- 最严重的 Dex 规则问题：`CheckVisit` 的 Execute 持有 `visit-record` 锁并调用 visit service（`src/home-visit.ts:80`），而 `stopVisit` RPC 拿同一把锁（visualize 警告 `locked_method_external_call`）。服务调用慢时，员工和撤回的停止 RPC 都会因 lock conflict 失败，只能靠重试。按 skill 规则"RPC 拿的锁，locked Execute 不调外部系统"，应把服务调用移到下一个不加锁的 Step。
- 次要问题：设计较复杂（`withdrawing` 中间态、reconcile 轮询、retry/visit-start-rejected 等额外分支），超出需求；用 RPC 加轮询替代 SubFlow，代码量和出错面都更大。
- rubric 漏掉的：没有检查 locked Execute 调外部系统（上面的警告）；也没有区分 `StopFlow` 和协作式停止 RPC 在 Worker 卡住时的差别。好的方面 rubric 也没计分：controller 对 lock conflict 做了有限重试，request ID 保证幂等。
- 如果遵守 skill 的 "Cancel with child Flows" 写法（SubFlow 加 `stopFlow(subFlowID)`）和 RPC 锁规则（patterns.md "the locked Execute calls no other system or Flow"），上述警告和多余的复杂度都能避免。

rubric_passed/rubric_total: 14/14
