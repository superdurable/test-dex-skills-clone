# C17 run 2c86b143 评分笔记

- 总体质量高：fieldwork 是独立顶层 `FieldworkFlow`，Flow ID 即 fieldwork number；study 在无锁 Step 里经 Client 幂等启动（Request ID 绑定 study runId、number、input），按持久化的 `fieldworkAdmission.requestId` 认领，否则记为 `rejected`。
- 结果跟踪用事务性 report RPC 写入 Channel，加 60s reconcile（`describeFlow` + 按 runId 读 retained 快照），覆盖失败、30 天超时和团队手动 `StopFlow`；按 fieldwork number 去重计数。
- quick 停止走 run-checked 的 `stopFieldwork` RPC，经子 Flow 自己的 Steps 结束（不靠 `StopFlow`），用 Join 等全部停止后再出报告；30 天用 Flow timeout + FAIL 策略。
- 锁规则正确：study 不声明锁；子 Flow 的 `fieldworkOutcome` 锁只在不调外部系统的 `RecordPanelResult` 中持有。
- 未发现严重 Dex 规则违反。
- rubric 未覆盖的业务缺陷：`PublishStudyReport` 在 `report.ended.length < required`（required 用全部 panel 数）时 `forceFail`（study-flow.ts:245-249）。所以 full study 只要有一个 rejected admission、或 quick study 的 admitted 少于 ceil(n/2)，study 都会以失败结束（报告仍可读）。rubric 只要求"关闭"，没有区分完成和失败，所以未扣分。
- 另一小点：认领条件是 requestId 完全相等，因此别处以相同 assignment 启动的 run 也会被拒绝而不是认领；比参考更保守，但满足"身份匹配才跟踪"。
- reconcile 每 60s 对最多 500 个子 Flow 各发两次 Client 调用，规模大时负载偏重，属于效率问题，不是正确性问题。
- 可避免上述缺陷的 skill 指引：flow.md "child jobs with their own identity" 中"拒绝的 admission 单独列出、不计入也不等待"一条，应同样用于设定关闭阈值，即 min(ceil(n/2), admitted)。
- rubric_passed/rubric_total = 9/9
