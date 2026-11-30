# 61387489 C17-survey-fieldwork 评分笔记

- 整体质量：结构清楚。FieldworkFlow 是独立的 top-level Flow，Flow ID 就是 fieldwork number，study 在 Execute 里用稳定的 RequestID 和 IgnoreError 启动它。panel 的启动、轮询、停止都在 Execute 里，轮询之间用 durable Timer，并设了 30 天的 Flow timeout。编译和 visualize 都通过。
- 最严重的 Dex 规则问题：study 只读子 Flow 自己写的 `fieldworkState.Outcome` Attribute（study.go:369-387），从不读子 Flow 的终态（没有 DescribeFlow/SearchFlows）。团队用 Dex StopFlow 或 terminate 停掉 fieldwork、或子 Flow 因 Step 失败而结束时，这个 Attribute 不会写入，observePanel 和 cleanupPanel 会一直轮询，study 永远不关闭（item 4、5 失败；quick 收尾的 item 6 也会因此卡住，但 item 6 本身的停止要求已满足）。
- rejected admission 被当成 Status "failed" 发到 panelResults 并计入 ForN（study.go:193-197）：违反"rejected admission 要有自己的状态，不能记为 failed"（item 1），也被计入 quick quorum（item 5）。
- rubric 没覆盖的优点：RequestStop RPC 按 attempt 校验，只停 study 自己的那次启动；stopFieldwork 在 ConfirmStart 时先 stop、再用同一个 reference 补发 start，处理了不确定的启动；controller 的 retry 保留了 StudyOutcome。
- rubric 没覆盖的缺点：panel 报告 failure 时 fieldwork Flow 是 ForceComplete（带 failed 输出），不是让 Flow 失败；团队在 controller 之外开的新 run 没有 StudyAttempt，readPanelOutcome 会持续报错（按"Run ties"不计分，只记录）。
- 本来能避免失败的 skill 指导：flow.md 的 "child jobs with their own identity"（用 reconcile Timer 通过 Client 读取子 Flow 终态，覆盖 manual StopFlow、失败和超时），以及把 rejected admission 记为单独状态、不计入 ForN 的 admission 规则。
- 6/9
