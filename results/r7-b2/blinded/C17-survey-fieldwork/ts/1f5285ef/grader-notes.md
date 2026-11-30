# C17 run 1f5285ef 评分笔记

- 整体：结构清晰，`FieldworkFlow` 是独立的顶层 Flow（Flow ID = fieldwork number），study 用 Step 通过 Client 以稳定 Flow ID 和 Request ID 启动，结果用 report RPC -> Channel -> `AttributeMap` 持久记录，并有每小时的 reconcile 读取子 Flow 状态；full study 和 quick quorum 的主干逻辑正确，停止走子 Flow 自己的 `stopFieldwork` RPC 和 Steps。
- 最严重的 Dex 规则问题：30 天上限没有用 Flow timeout（`startFlow` 没设 `timeoutMs`），而是用会被 stop RPC 取消的竞争 Timer Step `AwaitFieldworkLimit`（fieldwork.ts:115-131）。skill 明确写"整个 Flow 的 deadline 用 Flow timeout，不用竞争的 Timer Step"；没有 Worker 时该 Step 永远不会执行，fieldwork 不会自己结束。
- 第二个问题：没有 admission 概念。`FlowAlreadyStartedError`（别的请求已占用该 number）被直接当成"study 跟踪它"（study.ts:94-97），不核对任何持久化的业务身份，于是别人的 fieldwork 会计入 quorum，并在 quick 关闭时被 study 停掉（items 1、5、6 失败）。
- 相关隐患：fieldwork number 是 `${studyNumber}-${panelId}`，两者都允许 `-`，("A-B","C") 与 ("A","B-C") 会冲突，而冲突时上述缺陷会让 study 静默跟踪并停止另一个 study 的 fieldwork。
- rubric 未覆盖的点（好）：fieldwork 结束时会调用 panel service 关闭 fieldwork 以停止付费；stop RPC 幂等且区分 not-launched/stopping/ended；报告 RPC 只入 Channel，记录由 Step 去重。
- rubric 未覆盖的点（坏）：`ClientHolder.set` 是构造后注入 Client，接近 Dependency Injection 规则禁止的 post-construction wiring（参考答案用 provider，性质相近）；reconcile 和 stop 都读 latest run，不区分团队重试产生的新 run（rubric 说明不扣分）；只有在 Timer 触发时才 reconcile，报告频繁时 reconcile 会推迟。
- 可避免失败的 skill 指引：item 3 -> SKILL.md "A deadline for the whole process: The Flow timeout ... not a competing Step" 和 self-check.md "never a competing Timer Step"；items 1/5/6 -> SKILL.md "Start first"（ID reuse policy 拒绝复用、仅匹配 Request ID 时忽略 already-started，其他情况是冲突）以及 flow.md#child-jobs-with-their-own-identity（只跟踪身份匹配的子 Flow）。
- 5/9
