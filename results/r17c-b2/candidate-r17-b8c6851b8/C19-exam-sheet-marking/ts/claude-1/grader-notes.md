# 60b70703 / C19-exam-sheet-marking 评分笔记

- 整体质量高。10 个 worker Step 共用一把 `sessionLock`，准入、`grading` 和 `queued` 计数、结束判断都在这把锁下串行；两个各 1000 条的 Channel 满足 2,000 的上限；评分调用设了心跳和超时，也接上了 `AbortSignal`；服务日志里没有重复 apply，也没有多个 reference。
- 结束规则（item 5）没用 `ForceCompleteIfChannelsEmpty`，而是在锁下检查计数器后调 `forceComplete`（`src/session-flow.ts:227`）。准入 RPC 拿同一把锁；pending close 期间，新的加锁 RPC 会以 FLOW_CLOSING 失败；`queued` 要等 TakeSheet 的 Execute 提交后才减。所以保证等价，判通过。我核对过 skill：AnyOf 只有被选中的 Condition 会消费消息，两个 queue 同时非空时不会丢卷。
- 最主要的 Dex 设计问题：grading 是 top-level Flow，`GradeSheet` 在 Execute 里循环调 `waitForFlow` 加心跳（`src/session-flow.ts:188-197`），没有用 SubFlow 的 WaitFor。每张卷要占一个 Worker 槽位，最长一小时以上，Worker 重启后只能靠重试的 attempt 重新挂上。
- 由此有一个上限漏洞，rubric 没测到。`GradingFlow` 最长能跑约 8h（`ScoreSheet` 默认重试 4h，Flow timeout 8h），而 `GradeSheet` 只有默认的 4h 重试预算，作者注释自己也写了 "up to ~6h"。评分服务持续故障约 3h 以上，再赶上一次 Worker 重启，`GradeSheet` 就会走 `GradeFailed`，在子 Flow 还在评分时释放槽位，并发评分可能超过 10。在文档给出的 1m-1h 正常路径下上限成立，所以 item 3 仍判通过。用 SubFlow 不会有这个问题。
- controller 在 not-active 之后调 `describeFlow` 区分 ended 和 unknown（`controller.ts:60-68`）。这是带锁的 mutating RPC，符合 error-handling.md 的 "Closed-Flow races" 第 2 步，不算违规。
- 客观检查：compile 通过；visualize 记 fail。job.json 里的 `error` 是因为方案用了 `typescript ^7.0.2`，dexcli 的分析器加载不了（`reading 'Latest'`）。我在 scratchpad 副本里换 TypeScript 5.9.3 重跑，仍有阻塞错误：每个 Step 缺 `dex:explanation`/`dex:group`，`queues[i]` 动态访问 Channel，`anyOfQueues()` 把 Wait 藏进 helper，`GradeSheet` 用了 `client` 闭包。照 SKILL.md:496 修掉每个 visualize error 就能避免。
- 小问题：`main.ts` 先启动 Worker，之后才给 `let client` 赋值（`src/main.ts:14-34`），刚启动时 GradeSheet 可能拿不到 Client，失败后重试；SDK 依赖用的是 `^1.45.17`，没有精确版本。
- rubric 没覆盖的优点：`acceptedSheets` 给重复送来的卷去重；`OpenSession` 之前到达的 RPC 返回 not-ready，不会丢卷；永久的 4xx 错误直接 `forceFail`。
- 建议：照 skill 的 short-lived-parent 模式用 SubFlow 加 WaitFor 跟踪评分，可以同时解决槽位占用和上限漏洞。
- 10/10
