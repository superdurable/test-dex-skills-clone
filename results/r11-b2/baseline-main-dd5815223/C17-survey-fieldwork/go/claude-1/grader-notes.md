# d443139e (C17-survey-fieldwork) 评分笔记

- 整体质量较高：fieldwork 是独立顶层 Flow（Flow ID = fieldwork number），study 用稳定 Request ID + `IgnoreError` 启动，冲突时读子 Flow 存储的身份决定认领或记为 `rejected`；结果走 RPC -> Channel -> AttributeMap，并有 6 小时 reconcile Timer 读子 Flow 终态；quick study 达到 quorum 后用 `StopFlow` 停掉剩余 fieldwork；30 天是 Flow timeout；无锁、WaitFor 无副作用。compile 与 visualize 均通过。
- 最严重问题（item 1）：交付的 reopen 路径 `RetryFieldwork` 用 `IDReuseAllowIfPreviousFailed`（`app/fieldwork.go:149`），但 fieldwork 的所有业务失败（panel 拒绝、重试耗尽、30 天超时）都以 `ForceComplete(outcome{state:failed})` 结束（`app/fieldwork.go:242,251`），Flow 状态是 completed，于是"重试失败的 fieldwork"被拒绝，只有被 stop 的 run 能重试；README 声称可重试 failed 也不成立。
- item 5：全部 panel 都被 `rejected`（零 admitted）时，`startFieldwork` 仍无条件进入 `awaitFieldwork`，要等 6 小时 reconcile Timer 才关闭，不满足"立即关闭"。
- rubric 未覆盖的点：两处 `InvokeRPC(GetFieldworkDetails)` 把"run 不存在"按 `*dex.FlowNotFoundError` 判断（`app/study.go:174,299`），而 SDK 文档说 `InvokeRPC` 对缺失执行返回 `FlowNotActiveOrNotFoundError`（`DescribeFlow` 那处判断正确），该边界会变成 Step 重试直到失败；controller 直接启动的 Request ID 是 `direct:<number>`，不覆盖 panel 和 questionnaire，同号不同内容的直接启动会静默挂到已有 run；单个 Execute 中顺序启动最多 500 个 fieldwork 依赖 heartbeat 和重试，可接受。
- 加分点（rubric 未计分）：study 启动 Request ID 取完整请求的 hash，不同请求同号返回冲突；对迟到的 report 按记录状态幂等忽略。
- 可避免失败的 skill 指引：item 1 对应 `dex-app-builder/SKILL.md:283`（Child jobs with their own identity）"reopen 的 reuse policy 要允许所需的前一关闭状态、拒绝活跃 run"——要么失败时 `ForceFail` 让 Flow 以 failed 关闭，要么 reopen 用 `IDReuseAllowIfNotRunning`；item 5 的"零 admitted 立即关闭"skills 未明确覆盖，仅 rubric 要求（full study 零 admitted 时同样等 6 小时，但 item 4 无"立即关闭"条款故通过），修法是启动 Step 末尾先检查 running==0 再进入等待。
- 结果：7/9
