# f5ce5ff0 / C17-survey-fieldwork 评分说明

- 总体质量高：FieldworkFlow 是独立的 top-level Flow，Flow ID 只由 fieldwork number 派生；study 在 Execute 中用稳定 Request ID 启动，按 claimed run 做 reconcile Timer 观察，quick study 达到 quorum 后经 child 的 stop RPC 走自己的 Step 调用 panel stop，30 天 Flow timeout 用 HANDLER 并在 handler 中触发 panel stop。
- 外部服务调用正确：start reference 为 `dex:<runId>`，同一 run 的重试保持不变、retry run 换新；status 轮询用 durable Timer；stop 前 start 未确认时补一次 start 再 stop，覆盖 in-flight start。services 日志中同号多 reference 都来自 retry 新 run，属预期。
- 最严重的 Dex 规则问题：缺少 rejected admission 状态。`FieldworkAccess.startForStudy` 发现已有 run 的业务身份不匹配时直接 throw（`src/fieldwork-access.ts:30-33`），`StartStudyPanel` 经 `RetryStudyPanelStart` 每 60 秒无限重试（`src/study.ts:108,168-176`）；该 panel 永远没有 runId/outcome，full study 永远不会关闭，quick 的 quorum 也不是 `min(ceil(n/2), admitted)`。按 rubric，这只在 item 1 扣分。`FW-S-` 前缀只是 controller 内的保留，不能让该路径不可达。
- 遵循 skill 中 child-jobs-with-their-own-identity 的 "claim only when the persisted identity matches, otherwise record the start as rejected and exclude it from the quorum" 即可避免该失败。
- 次要观察（未计分）：fieldwork 遇到 panel failure 时以 forceComplete 加 failed outcome 结束，而非 fail Flow，业务上等价，已判通过；quick study 在 quorum 后会等所有被 stop 的 run 到达终态才关闭（rubric 允许，但若 panel 长期不可用会延长关闭）；report 中 manual stop 和 timeout 都显示为 failed，未区分原因。
- rubric 未覆盖的优点：controller 的 retry 使用 `ALLOW_IF_NOT_RUNNING` 和新 Request ID，且保留 originalRunId 让 study 继续跟踪原始 run；`readFieldwork` 用带 runId 的 RPC 读旧 run。
- objective：compile pass；harness 的 visualize 为 tool error（无诊断），记为 skipped；agent 自己生成的 `.local/graphs/*.json` 均 valid 且无诊断。
- rubric_passed/rubric_total = 8/9
