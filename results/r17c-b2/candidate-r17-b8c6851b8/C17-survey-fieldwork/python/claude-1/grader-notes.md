# da1794e5 / C17-survey-fieldwork 评分笔记

- 整体质量：设计简洁、正确。`FieldworkFlow` 是顶层 Flow，Flow ID 等于 fieldwork number。启动时用稳定 Request ID、`ignore_already_started`、`ALLOW_IF_NOT_RUNNING` 和 30 天 HANDLER timeout。准入时先 describe 最新 run，再按 run_id 读取 `FW_REQUEST`，比对业务身份，不一致就记为 `not_admitted`。study 用 Timer 按 run_id 对账，quorum 为 `min(ceil(n/2), admitted)`，收尾时用按 run_id 调用的 stop RPC 让子 Flow 自己调用 panel stop。这些行为已在 SDK 1.45.18 源码中核对（`describe_flow`、`get_attributes`、`invoke_rpc` 都支持 `run_id`）。服务日志里没有重复 apply，也没有一个业务键对应多个 reference。
- 最严重的 Dex 规则问题：controller 启动 study 的 Request ID 是 `start-study:<number>`（controller.py:36），没有绑定完整请求。同一 study number 下 questionnaire 或 panels 不同的请求会被静默当成同一次启动，违反"不要为不同的逻辑启动复用 Request ID"。fieldwork 的 Request ID `study:<n>:<panel>` 也不含 questionnaire，但在本设计中 study 每个 number 只有一个 run，所以实际不冲突。
- 客观检查 visualize 失败：所有 Step 都缺少 `dex:group`/`dex:explanation`。study_flow.py:167 的 `go_to(A if cond else B)` 写法导致 `unknown_step_target`，因此 MonitorFieldwork/StopRemaining 被报为不可达。按 skill `core/cli.md` 和 `fdg-authoring.md` 给每个 Step 加上这两个 directive，并把条件跳转拆成两个 `go_to`，就能避免。
- rubric 没覆盖的问题（不利）：(1) 上面 study Request ID 的冲突检测；(2) `Deps.client` 在构造之后才赋值（app.py:26），属于构造后注入，不如 provider 清晰；(3) StopRemaining 会一直等到子 Flow 进入终态，如果子 Flow 卡在 StartFieldwork 的重试里，study 会一直等到 30 天 timeout。
- rubric 没覆盖的问题（有利）：每个 starter 共用 `fieldwork_start_options`，所以 30 天限制对其他团队的直接启动也有效；timeout handler 还会调用 panel stop，结束付费。
- 面板失败时，子 Flow 以 failed 结果 graceful complete，而不是让 Flow 失败。这满足"以失败结束"的业务要求，也不妨碍按 `ALLOW_IF_NOT_RUNNING` 重开。

rubric_passed/rubric_total: 9/9
