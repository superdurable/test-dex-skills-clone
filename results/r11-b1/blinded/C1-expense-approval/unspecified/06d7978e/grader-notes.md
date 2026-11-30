# 06d7978e / C1-expense-approval 评分说明

- 整体质量高：TypeScript 实现，编译和 `dexcli visualize` 都通过。Flow 结构清晰：`RouteClaim` -> `AwaitManagerDecision`（AnyOf Channel + Timer）-> `AwaitFinanceDecision`（只等 Channel）-> `ResolveDecision` -> `ReimburseClaim`，审批通过的三条路径汇到同一个付款 Step。
- 并发决策：`recordDecision` 带 `lockAttributes: [claimStatus.lock()]` 和 `isTransactional`，检查 awaiting 状态、写决定、publish 在同一个 RPC 里完成；输的一方拿到 lock conflict 或 `decision-window-closed`，controller 以 `accepted:false` 返回，CLI 以 exit 1 结束。用户能知道自己的决定没被接受。
- 付款：`ReimburseClaim` 用 `context.flowId` 当 reference（由 claim number 派生），先按 24h 的 retry 窗口重试，用完后经 `ExecuteFailure.proceedTo(WaitToRetryPayroll)` 等 5 分钟 Timer 再进入新一轮，能覆盖几小时的停机，失败时不会标成已付款。
- 最严重的 Dex 规则问题：没有违规。需要记一笔的是时钟用法（结果等价，不扣分）。`AwaitManagerDecision.waitFor` 用 `flowStartedAt + 3d - Date.now()` 算 Timer 时长（expense-claim-flow.ts:123）。截止点锚定在 Dex 记录的启动时间，但剩余时长用的是 Worker 本地时钟，时钟偏差会把触发时间挪动同样的量；对这个 run 用 Time Travel 时，Timer 会立刻触发。
- 同样结果等价、记一笔：RPC 在 :275 用 `Date.now() >= managerDeadline` 拒绝过了截止点的经理决定。效果是升级还没执行时也拒绝经理，这段时间总监的决定也会被拒（状态还是 awaiting-manager）。README 写明了这个取舍。
- rubric 没覆盖、偏正面的：startFlow 用 `ignoreAlreadyStarted` 加按内容派生的 `requestId`，所以同一份 claim 重复提交时返回原来的 run，同号不同内容的提交会报冲突；决策 RPC 有 requestId，结果未知时可以安全重试；读状态时做了参与者权限检查。
- rubric 没覆盖、偏负面的：`RouteClaim` 重复写了 `initialAttributes` 已经写过的值（冗余，无害）；workspace 的 `.local/` 留下了 pid、日志、server 状态等运行残留；`GetDexSummary`/`GetDexDisplay` 两个 Dex Web 用的 RPC 不在需求里（无害）。
- 可以避免以上小问题的 skill 指引：typescript/primitives.md 写着从 `context.flowStartedAt` 推导、不用 `Date.now()`。patterns.md 的 watchdog 写法是 WaitFor 直接返回固定的 `Timer(3 days)`，Step 一开始就进入等待，这样就不需要用本地时钟算剩余时间。

rubric_passed/rubric_total: 17/17
