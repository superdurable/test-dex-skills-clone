# 6eb1ac10 / C17-survey-fieldwork 评分说明

- 总体质量较高：`FieldworkFlow` 是顶层 Flow，Flow ID 即 fieldwork number（`FW-<studyNumber>-<i>`，studyNumber 字符集受限，映射无歧义）；StartFlow 用完整输入哈希做 Request ID + `ignoreAlreadyStarted` + `DISALLOW`，30 天 Flow timeout 统一由 `startFieldwork` 设置；报告走 RPC -> Channel，加每小时 reconcile Timer 读子 Flow 终态，覆盖团队手动 stop 与超时。
- 最严重的 Dex 规则问题：已被另一请求占用的 fieldwork number（rejected admission）被记为 `state: "failed"` 并计入 `endedCount`（study-flow.ts:120,124,171）。skill 明确要求"record a rejected admission ... never wait for, count, or stop that run"。full 研究里这只是报告错把它列为失败；quick 研究里 quorum 变成 `ceil(n/2)` 而非 `min(ceil(n/2), admitted)`，被拒的编号多时研究会在没有任何 fieldwork 结束时就关闭并停掉其余 fieldwork（第 1、5 项失败）。
- 没有任何锁，RPC 只 publish 到 Channel，记录只在顺序 Step 中写，所以不存在"持锁调用 Client"的问题；第 9 项通过。
- `Deps` 先注入构造函数、bootstrap 后 `set(client, studyFlow)`，相当于 Client provider，按 rubric 视为构造注入；但它是可变的后置 setter，Dex 仓库的 DI 规则会挑剔这种写法（rubric 未计分）。
- fieldwork 失败时 Flow 以 `gracefulComplete({status:"failed"})` 正常完成而不是失败，团队在 Dex 里看到的是 completed；业务上仍能区分，第 2 项判通过，但 rubric 对"completes with count or fails"未细化。
- run 隔离（不计分）：reconcile 和 stop 都作用于 latest run（`describeFlow`/`stopFlow`），用 runId 比对检测到替换 run 时记为 failed "replaced"，但 `stopFlow` 仍可能停到团队新起的替换 run；参考答案用 run-checked stop RPC 避免。
- `RecordFailure` 只经 `ExecuteFailure.proceedTo` 到达，visualize 报 unreachable_step 属误报；`fieldwork-origin` 只在 start 时写入，unused_resource 也属预期。
- AwaitFieldwork 每轮 goTo 自身都会重置 1 小时 reconcile Timer，报告持续到达时 reconcile 会被推迟，但报告有限，最终会触发，不构成卡死。
- 若遵循 `dex-app-builder/SKILL.md` 中"Child jobs with their own identity"一条及 `references/core/flow.md#child-jobs-with-their-own-identity` 的"record a rejected admission that the parent lists but never waits for, counts, or stops"，并按 admitted 数计算 quorum，第 1、5 项都可避免。
- rubric 未覆盖的优点：controller 提供直接启动 fieldwork 也强制 30 天 timeout、claim 时 describe-read-describe 绑定 run ID、StopFieldwork 对 not-active 的情形再读终态区分"已结束"与"被我们停止"。

rubric_passed/rubric_total = 7/9
