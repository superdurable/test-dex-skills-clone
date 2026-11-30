# 721c42da grader notes (TypeScript)

- 整体质量高：一个长时间运行的轮询方法调用就覆盖整个 check，因此 3 天期限可以用 Step options（method timeout = total duration = 3 天，3 次尝试，`ExecuteFailure` → `RecordCheckOverdue`）来保证。每次变化先通过 Flow 自己的 RPC `recordCheckState`（持锁，带 seq 幂等）提交 Attribute，再写 Stream；checkpoint 用 `getLastHeartbeatValue`；控制器先读当前状态，再用 seq 过滤 Stream 中的旧消息。
- 最主要的 Dex 规则风险：在 Execute 中经 Client 调用本 Flow 的 RPC 来做中途提交，依赖构造后才注入的 `ClientHolder`（post-construction wiring）。另外，任何导致重试耗尽的错误（例如 RPC 连续失败）都会被记成 `check overdue`。rubric 接受这种形态。
- rubric 没覆盖的问题：handler 只在 traveler 存在时才通知；`idReusePolicy` 用的是 DEFAULT。没有缩短任何业务时长。
- 失败项：无。

rubric_passed/rubric_total: 11/11
