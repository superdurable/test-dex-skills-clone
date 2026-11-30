# ac049441 / C17-survey-fieldwork 评分笔记

- 整体质量：中等偏上。fieldwork 是独立的 top-level Flow（Flow ID 只由 fieldwork number 派生），study 在 Execute 里用稳定 Request ID 启动；panel 调用都在 Execute，状态轮询用 durable Timer，stop 走 run-checked 的 stop RPC，再由子 Flow 的 `StopPanel` 调 panel stop；schema 声明完整，没有锁上的外部调用。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：30 天上限没用 Flow timeout，而是用 `AwaitFieldworkEnd` 里的 30 天 Timer（`fieldwork.py:148-152`，启动选项 `app.py:55-60` 没有 `timeout`）。Worker 不在时 run 不会按时结束。
- 第二个问题：reconcile 只读子 Flow 的 `fieldwork-original-outcome` Attribute（`app.py:121-130`），从不读子 Flow 的终态。团队直接 `StopFlow` 或 run 异常结束时没有 outcome，full study 永远不关；quick study 的 quorum 会卡住，或者过了 quorum 之后还在等那个 panel（`study.py:152`）。第 4、5 项因此不通过。
- 第 1 项：没有 rejected admission 路径。同号已被别的请求占用时 `launch_panel` 直接 re-raise（`app.py:70-72`），`LaunchPanel` 按默认策略无限重试，`AwaitAdmissions.for_n(n)` 永远等不齐，study 卡住。`FW-STUDY-` 前缀只是本 controller 的保留约定，挡不住其他团队在自己系统里启动同号 fieldwork。
- 另外：如果团队重试后最新 run 已关闭，`launch_panel` 在 `FlowAlreadyStartedError` 后用 RPC 读最新 run，也可能一直失败。这属于 run tie 路径，不计分，只记录。
- rubric 没覆盖的：好的方面，stop-before-start 处理细致（`StopPanel` 先 stop 再用同一 reference 重放 start，`fieldwork.py:178-186`），重试的 run 带着 original outcome，study 仍按原 run 汇总。不好的方面，quick study 过 quorum 后要等所有被 stop 的 fieldwork 回报终态才关；panel 失败时 fieldwork 以 completed 加 failed outcome 结束，不让 Flow 失败。
- 对应的 skill 指引：遵守 flow.md 的 Flow timeout 规则（用 start 选项的 `timeout` 表达业务时限，而不是 Timer Step），第 3 项就能通过；child-jobs-with-their-own-identity 要求 reconcile 通过 Client 读子 Flow 的终态（status），并把身份不符的 start 记成 rejected admission。照做的话第 1、4、5 项都能通过。

rubric_passed/rubric_total: 5/9
