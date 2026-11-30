# C19 / 4353e6df 评分笔记

- 总体：核心并发设计正确（`counts` Attribute 锁串行化 RPC 准入与单 dispatcher，`forceCompleteIfChannelsEmpty(..., sheets)` 原子结束，DISALLOW 防止重开 session），但交付物自称 "incomplete draft, not runnable"：编译失败、没有 `exam.Main`、没有 Registry/Worker/Client 引导，`AtomicReference<Client>` 从未被设置。
- 编译失败原因：`RPCInvokeOptions.Builder.requestId` 在 Java dex-sdk 中不存在（核对 1.45.2 源码；`GradingJob.java:37`、`Controller.java:28`）。`build.gradle` 还钉在 1.45.0，而不是 registry 上的最新 1.45.2。
- 最严重的 Dex 规则问题：有独立身份的 top-level 子 Flow 的回报没有被幂等接收。`DispatchSheets` 收到任何 report 都把 grading 减 1（`MarkingSession.java:56`），不核对 grading number。`NotifySession` 在 Execute 中调用 RPC，属于 at-least-once，重试会重复回报，导致超出 10 的上限，或在仍有评分进行时提前结束 session。
- 另一个边界问题：RPC 送来重复的 grading number 时，`ignoreAlreadyStarted(true)` 静默忽略这次启动，但 grading 仍然 +1，之后不会再有回报，session 永远不会结束（controller 只在首批内部去重）。
- rubric 漏掉的点：没有检查回报的幂等性和重复 grading number；item 9 也没覆盖在 Step 中用 Client 跨 Flow 调用的规则（本解法这部分基本正确：稳定 ID、DISALLOW）。
- 好的方面：单 dispatcher 用 `anyOf(reports, sheets)` 和 `until(reports)` 按槽位切换等待；首批计数通过 `addAttribute` 在启动时写入，这样首个 Step 之前到达的 RPC 也能计数正确。
- 能避免失败的 skill 指引：`dex-app-builder/SKILL.md` "Child jobs with their own identity"，以及 `core/flow.md` 的伪代码（"record its outcome under job.number; a repeat changes nothing"）可避免非幂等回报；`java/primitives.md` "RPC request ID where the installed SDK has it" 可避免编译失败；`java/java.md` 的 Registry/Worker/Client 引导（DexConfig）可避免 item 1/8 缺少注册和入口；`java/primitives.md:364` "Register the child Flow in the same Registry"。
- rubric_passed/rubric_total = 7/9
