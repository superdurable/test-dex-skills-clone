# 615e7fe7 / C17-survey-fieldwork 评分笔记

- 总体：结构清楚。fieldwork 是顶层 Flow，Flow ID 只由 fieldwork number 派生；Client 启动用稳定的 Request ID，并做了身份校验。panel 的 start/status/stop 都在 Execute 里调用，用持久化 Timer 轮询；quick 关闭时按 run ID 通过 RPC 停止，并且会调用 panel stop。编译和 visualize 都通过。
- 最严重的 Dex 规则问题：study 对账只读子 Flow 的 `fieldworkState` Attribute（study.go:282-295），从不读运行的终态（DescribeFlow 或 search）。团队用 StopFlow 停掉的、超时的、失败的子 Flow 不会再运行任何 handler，Attribute 一直不是终态，于是 full study 永远不关，quick 的 quorum 也会卡住（第 4、5 项不通过）。
- 30 天上限用的是 `EnforceDeadline` Timer Step（fieldwork.go:167-176），没在 StartFlowOptions 里设置 Flow timeout（第 3 项不通过）。Worker 不在时，运行不会自己结束。
- 被拒的 admission 记成了 `Failed`（study.go:121-123），算进 terminalCount，也就计入了 quorum（第 1、5 项不通过）。
- rubric 没覆盖到的问题：WatchPanel 和 WatchStudy 每 2 秒轮询一次，fieldwork 跑几周会累积几十万次 Step 执行，history 和成本都很高，间隔应该按天来设。EnforceDeadline 取消 StartPanel 后，如果 start 还没送到，panel stop 会返回 pending，StopPanel 会一直重试，最长 365 天。WaitFor 里用了 `time.Until`。
- rubric 没覆盖到的优点：RequestStop RPC 会校验 run ID；retry 用新的 reference 和 `IDReuseAllowIfNotRunning`，并保留 history，所以被领取的旧 run 结果还能读到。服务日志里 start 共 513 次 applied，只有一个 fieldwork number 用了两个 reference，那是有意的 retry。
- 遵守这些 skill 规则就能避免上面的失败：
  - 第 4、5 项：`flow.md#child-jobs-with-their-own-identity` 的 reconcile 步骤（先 DescribeFlow 看终态），以及 SKILL.md "A child can close without running its own reporting code"。
  - 第 3 项：同一节 "each starter sets its Flow timeout, because the Flow timeout is a start option"。
  - 第 1、5 项：同一节 "the run is not this parent's child, so never wait for, count, or stop it"。
- 5/9
