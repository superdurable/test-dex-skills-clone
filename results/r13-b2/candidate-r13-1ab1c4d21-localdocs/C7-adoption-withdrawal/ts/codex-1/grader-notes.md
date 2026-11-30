# 6eab7002 / C7-adoption-withdrawal 评分笔记

- 总体：质量较高、考虑周到。visit 是独立 `HomeVisit` Flow，由 Client 以稳定 Flow ID 启动，申请 Flow 用 durable Timer 加只读 `readRun` RPC 轮询结果；visit 的预订 reference 按 run 固定，取消路径 cancel → 同 reference 补 book → 再 cancel，能覆盖预订在途的情况；21 天 Flow timeout 加 `handleTimeout` 取消。编译和 `dexcli visualize` 都通过。
- 机制偏离：全程不用 Channel 和 SubFlow，改用持有 Attribute lock 的 RPC 加 `cancelingSteps`/`nextSteps`；停止 visit 用 visit 自己的 `stop` RPC，不用 `StopFlow`。按"等价机制"规则，第 3、4、7 项判通过。
- 最严重的问题（第 5 项）：`decide` RPC 先记录 `decision_pending`，并回复 `accepted: true`，随后 `ResolveApplication` 开一个 1 秒 Timer 窗口；窗口内到达的 withdraw 会覆盖已记录的决定（`src/adoption.ts:40,156,293`）。这既不是"server commit 顺序"定义，也不是"同一次 observation"定义，一个窗口接受了两个请求，违背"决定之后的撤回不改变任何结果"。
- rubric 没覆盖到的缺陷：`StartApplicationVisit` 重试时如果看到 `withdrawing` 就直接 `FinishWithdrawal unstarted`（`src/adoption.ts:82`）。如果上一次尝试已经在 server 上启动了 visit、但没来得及返回，这个 visit 会继续运行，visitor 照样会被派出。更稳妥的做法是总是用同一个 requestId 先 start 或 claim，然后再 stop。
- rubric 没覆盖到的优点：精确到 run ID 的 claim 和读取、partner 冲突校验、取消失败时显式 `visitCancellationFailed`、controller 处理 lock 冲突重试。
- 可以避免失败的 skill 指导：`dex-app-builder/references/core/patterns/control-structures.md` 的窗口和仲裁模式（同一把锁下由第一个提交的请求关闭窗口，之后的请求拒绝），或用 `AnyOf` 把 withdrawal Channel 声明在 decision Channel 之前，都能避免用计时窗口来定义"同时"。
- 结果：13/14
