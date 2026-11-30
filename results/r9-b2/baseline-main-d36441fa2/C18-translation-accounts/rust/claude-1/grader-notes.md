# 5352069b / C18-translation-accounts 评分笔记

- 整体质量高：编译与 `dexcli visualize` 均通过。采用 rubric 允许的“账户 Flow 通过 Client 启动顶层 TranslationFlow（ID `translation-<number>`）+ RPC 回报 + 2 分钟对账 Timer”设计，25 个 `TakeDocument` worker 用 `REQUESTS.for_one` 取件，500 上限在 `AdmitDocument` 中按 Channel size 检查。
- 关闭流程完整：`CloseIntake` 与 `AdmitDocument`、`TakeDocument` 共用 `intake-closed` 锁；关闭后取到的文档经 `ReturnDocument` 新建 redelivery 提交 Flow 交还；空闲 worker 用 `AnyOf(for_one, graceful_completion_requested)` 退出（SDK 1.45.8 文档确认消息优先于请求，排队文档不会丢）；`StepDecision::graceful_complete` 等其他 Step 结束后才完成。
- 重开：提交 Step 遇 `FlowNotActiveOrNotFound` 用 `AllowIfNotRunning` 启动账户再投递；启动输入不带文档，但文档留在提交 Flow 直到被接受，保证等价。
- 最严重的 Dex 规则问题（轻微）：`AwaitTranslation` 的 `describe_flow` 对账只按 Flow ID 读取最新 run，未核对已认领的 `run_id`（skill 要求父 Flow 只接受能对应到其认领 run 的读取/回报）；运维重试翻译后会把新 run 状态算到旧槽位上。
- 其他 rubric 未覆盖的问题：`ReportOutcome` 只重试 5 次/600s 且无失败处理，回报失败会让已完成的翻译以失败结束；`OfferDocument` 被拒后每 30s 一次 `go_to(self)` 无限循环，长期拒收时历史持续增长；`offer()` 在 Execute 内对锁冲突做 `thread::sleep` 内存重试（有界，影响小）；`FlowAlreadyStarted` 分支只记日志释放槽位，未按 skill 记录被拒的 admission（因 Request ID 仅由编号派生，实际几乎不可达）。
- `visualize` 的 `locked_method_external_call` 警告为误报：`TakeDocument` 加锁的 Execute 只读写本 Flow 状态，未调用外部系统。
- 若遵循 dex-app-builder SKILL.md “Child jobs with their own identity are top-level Flows”一条中“只接受能对应到认领 run ID 的读取”和“让失败恢复 Step 回报”，可避免上述对账与回报问题。

9/9
