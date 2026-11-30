# C17 survey fieldwork / 56b6bc56 评分笔记

- 整体质量较好：`FieldworkFlow` 是独立的顶层 Flow，Flow ID 就是 fieldwork number（`fw-<study>-NNN`），在 Step 的 Execute 里通过 Client 启动，Request ID 稳定，30 天用的是 Flow timeout（handler 里 `force_fail`）；Channel + AttributeMap 持久记录结果，每小时一次 reconcile Timer 能覆盖团队手动 stop 和超时；quick study 收尾时会用 `stop_flow` 停掉剩下的 fieldwork。E2E 测试三项都通过，compile 和 visualize 也通过。
- 最严重的 Dex 规则问题（item 1）：panel service 失败时走 `RecordFailure -> ReportOutcome -> graceful_complete`，run 以 COMPLETED 结束；而 controller 的重试路径 `retry_fieldwork` 用的是 `IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED`，它只允许 failed/canceled/terminated。结果是最常见的那种失败 fieldwork 根本没法按原号重试（会抛 `FlowAlreadyStartedError`）。业务失败应该用 `force_fail` 让 run 以 failed 结束，或者改用 `ALLOW_IF_NOT_RUNNING`。
- item 5：没有任何 fieldwork 被接纳（全部 rejected）时，study 要先等 1 小时的 reconcile Timer 才关闭，不符合 rubric 要求的"立即关闭"。应在 `StartFieldwork` 结束时判断：一个 RUNNING 的都没有就直接 `go_to(CloseStudy)`。
- 其他不扣分的观察：`StudyFlow.set_fieldwork_flow` 是构造之后再注入（ClientRef 也是晚绑定的持有者），违背 constructor injection 的风格，但 Client 确实是从构造函数传进来的，item 6 不受影响。子 Flow 在完成之前就上报，study 收到报告就把它记为 ended，rubric 没有要求一定等到 terminal 状态。
- rubric 没覆盖到的：业务失败用 COMPLETED 表示，所以 fieldwork 团队查状态时看到的是"成功完成"，必须再读 `fieldwork-outcome` 才知道其实失败了；这和 item 2 的"completes with the count or fails"有点冲突，这里按"失败结果已被持久记录"给了 pass。没有用锁，但写 PANELS 的只有串行执行的 Step，RPC 只做 publish，所以不存在竞争。
- 能避免这些失败的 skill 指导：`dex-app-builder/references/core/flow.md` 里的 ID reuse 表（"Allow if previous failed starts a new run only after a failed, canceled, or terminated run"），要和子 Flow 的结束状态对照起来看；quorum 的计算要用 `min(ceil(n/2), admitted)`，admitted 为 0 时立即关闭，参考 `flow.md#child-jobs-with-their-own-identity` 里的 admission 规则。

7/9
