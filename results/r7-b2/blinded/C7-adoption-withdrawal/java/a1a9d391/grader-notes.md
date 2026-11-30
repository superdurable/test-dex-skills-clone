# a1a9d391 / C7-adoption-withdrawal 评分笔记

- 总体：Java 实现编译与 `dexcli visualize` 均通过。采用 top-level 子 Flow（`HomeVisit`，稳定 Flow ID + Request ID + 21 天 timeout）加 1 分钟 Timer reconcile 的设计；仲裁用单个 `state` Attribute + Execute lock + 单个 `wake` Channel，withdrawal 在锁内优先判断，业务行为全部正确。
- 最严重的 Dex 规则问题：`ReconcileVisit.execute` 通过 Client 调用自己 Flow 的 `recordVisitResult` RPC（`Adoption.java:74`）。违反 skill「Step 或 RPC 内只通过 handler Context 读写自身 Flow，Execute 中的 Client 只用于其他 Flow」（dex-app-builder/SKILL.md）。应改为在一个加锁的短 Step 中直接写 `state`。
- 第二个问题：`AwaitEvents` 的 1 分钟 Timer 在 `COUNSELOR_REVIEW` 阶段仍无限循环 `goTo(AwaitEvents)`。counselor 无期限，history 会无界增长；skill 的 Polling 规则要求 bounded loop，Timer 只应在 visit 运行期间存在。
- 其他小问题：加锁的 `AwaitEvents` 没有设置短 retry budget（skill「Close a reply window」规则）；`withdraw` 遇到 lock conflict 时 controller 不重试；visit 结果最多延迟 1 分钟才被发现（visit 不回报，只靠 polling）；`AwaitEvents` 名字偏泛。
- rubric 遗漏：没有条目检查「从 Execute 用 Client 操作自身 Flow」和「无界 polling loop / history 增长」，所以以上两个问题不扣分。它要求的是 per-stage 的 `AnyOf(withdrawal, X)` 结构；本方案用单 wake Channel + Attribute 仲裁，保证相同，所以按替代设计判通过。
- 优点：README 明确说明了「同一时刻」的边界（锁内 commit 之前已 admit 的事件）；`StopFlow` 正确处理 not found / not active / closing；partner 直接启动也使用同样的 ID、request ID 和 21 天 timeout。
- 遵循 skill「Child jobs with their own identity」的 report RPC 变体（子 Flow 调父 RPC 发布到 Channel），或 Cancel with child Flows 中的 SubFlow 方案，就能同时避免自调用 RPC 和无界 polling。

rubric_passed/rubric_total: 14/14
