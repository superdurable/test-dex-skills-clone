# C7-adoption-withdrawal / 887b68b3 评分说明

- 整体质量：较高。visit 用顶层 `HomeVisitFlow`（Flow ID `HV-<app>`，Client 启动 + `reportVisitResult` RPC 回报 + 12h reconcile Timer），属于 rubric 认可的替代设计；StopFlow、Client 构造注入、Channel 声明顺序、Timer 赢后的 withdrawn 复查都处理到位，compile 和 visualize 均通过。
- 最严重的 Dex 规则问题（item 6 失败）：作者把"决定"定义为"Flow 记录之后"。`AwaitCounselorDecision` 已消费决定后，`ApplyCounselorDecision` 仍会因中间提交的 withdraw RPC 改成 withdrawn（`adoption-application-flow.ts:278-280`），而 `decideApplication` 已回 "received"。这违反 skill "A cancel that arrives after the last decision was consumed ... cannot change the outcome"，也是 reply window 要避免的"告诉调用方已接受却被忽略"。另外两个决定都会收到 "received"，窗口一次接纳多个请求。
- 21 天上限没用 Flow timeout，而是 visit Flow 内每日轮询、到 `flowStartedAt+21d` 自行结束（item 8 按"等效机制"给过）。但它依赖 Worker 执行最后一步，弱于 server 端的 Flow timeout；skill 写的是 "Set a Flow timeout on every child"。
- 第一阶段 status 没有写入，靠 unset 默认值，由 controller 映射为 `awaiting-home-visit`（item 9 给过，但原始 Client 读到的是空值）。
- rubric 未覆盖的优点：reconcile Timer 能处理 visit 被团队停掉或超时却没有回报的情况；controller 区分 lock conflict 重试和已关闭的 Flow。
- rubric 未覆盖的缺点：`withdrawApplication` 写 `status`，Steps 也加锁读它，与 skill "RPC 只 publish，不写 waiting Step 读的 Attribute（reply window 除外）"的界线有冲突；`AwaitCounselorDecision` 走 withdrawn 时用 `gracefulComplete` 正常结束（rubric 允许）。
- 如何避免 item 6 失败：按 skill patterns.md "Cancel with child Flows" 中 "Once the decision is final, close without consuming the cancel Channel" 和 "A cancel ... after the last decision was consumed ... cannot change the outcome"：`AwaitCounselorDecision` 的 Execute 消费决定后直接完成；或按 "Close a reply window with an Attribute lock"，让 decision RPC 在同一锁内关闭窗口并记录结果。
- 如何避免 item 8 的风险：按 "Set a Flow timeout on every child"，启动 visit 时传 21 天 Flow timeout（Client start options）。

rubric_passed/rubric_total: 13/14
