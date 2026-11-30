# 8016544b / C17-survey-fieldwork 评分说明

- 整体质量高：`FieldworkFlow` 是顶层 Flow，Flow ID 就是 fieldwork number；study 在 `AdmitPanels` 的 Execute 里用稳定 requestId + `ignoreAlreadyStarted` + `ALLOW_IF_NOT_RUNNING` 启动，并且只在持久化的 `fieldworkDetails` 一致时 claim 已有 run，否则记为 `admitted:false`（独立状态，不算 ended/failed，不计入 quorum，也不 stop）。
- 跟踪靠 Client 按 claimed run ID 做 reconcile 读（`describeFlow(fw, runId)` + `getFlowRunAttributes`），所以 team 直接 `StopFlow` 或 timeout 的 run 也能记为 ended；quick study 的 `min(ceil(n/2), admitted)` 是按记录去重计数的。
- 停止走子 Flow 的 `requestStop` RPC → Channel → `AwaitFieldwork` 调 panel stop，Dex stop 和 panel stop 都覆盖到了；30 天用 Flow timeout（Handler policy），handler 里会 stop panel。
- 最严重的 Dex 规则问题：无。WaitFor 里只有 Timer/Channel，没有加锁的 RPC，schema 完整。
- rubric 没覆盖的弱点：(1) fieldwork number `FW-<study>-<panel>` 不是单射，(`A-B`,`C`) 和 (`A`,`B-C`) 会撞号，第二个 study 的 panel 会被误判为 not admitted（参考答案用了长度前缀）；(2) study requestId `study:<n>:<fw>` 没带 questionnaire，靠 study Flow ID 的 `DISALLOW` 才能保证唯一；(3) panel 报 failed 时 fieldwork Flow 是 gracefulComplete 一个 failed outcome，不是让 Flow 失败（业务上能区分，判 pass）；(4) `MonitorFieldwork`/`AwaitFieldwork` 每次轮询都 GoTo 自己，持续数周会让 history 变得很长；(5) 500 个 panel 全部放在一个 Step 的一次 Execute 里启动，一个失败会让整批重试（幂等，所以安全）。
- 好的地方：timeout handler 会 stop panel；用 `stopReason` Attribute 让重复 stop 保持幂等；不在 WaitFor 里调用外部服务。
- 客观结果：compile pass；job.json 里 visualize 是 `error`（`visualizeFiles` 为空，没有 diagnostic code，很可能是工具那边的问题），按模板记为 fail，没有影响 rubric。
- 服务日志：14 次 start 用了 14 个不同的 reference，没有 key 被 apply 两次。
- 撞号问题在这个 skill 快照里查不到明确的规则（没有 ID 拼接要无歧义的指导）；参考答案用长度前缀解决，建议在 `flow.md#child-jobs-with-their-own-identity` 里补一条。

9/9
