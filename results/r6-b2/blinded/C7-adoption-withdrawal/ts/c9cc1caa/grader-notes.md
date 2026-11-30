# C7 c9cc1caa 评分备注

- 总体：设计正确。采用 rubric 允许的替代方案：`StartVisit` 用 Client 以稳定 Flow ID 启动顶层 `HomeVisitFlow`（`timeoutMs` 21 天），visit Flow 通过 `reportVisitResult` RPC 把结果发回 `visit-reports` Channel；撤回走 Channel，两个 wait 都把 `withdrawal` 声明在前、Execute 先检查撤回；`StopVisit` 在关闭前 `stopFlow` 并把 not found/not active/closing 当作已停止。
- 额外加固：单个 `application-state` Attribute 加锁串行化 RPC 与 Step，`withdrawal_pending` 状态覆盖 `StartVisit` 之前就到达的撤回；所有启动都带 requestId 和 `ignoreAlreadyStarted`。
- 最严重的 Dex 规则问题：无。Client 通过构造函数注入的 `Dependencies` holder 在 bootstrap 后填入，符合 TS skill 的 “inject a holder that is set after bootstrap”。
- 客观检查：compile 通过；`dexcli visualize` 失败只因 `src/flows.ts` 里有两个 Flow（`multiple_flows`，需要 `--flow`），不是建模错误。每个 Flow 一个文件（reference 就是这样）可以避免。
- rubric 没覆盖的缺点：(1) 在 counselor 阶段撤回也会进入 `StopVisit`，把早已结束的 visit 记成 `stoppedVisitNumber`，“哪个 visit 被停止” 的语义不准；(2) visit Flow 只有员工调用 `requestVisitCheck` 后才调 visit service，不调就到 21 天按 fail 结束，算是一种模拟；(3) 21 天 Timer 和 Flow timeout 同时存在，有冗余；(4) 代码压成单行，可读性差。
- rubric 没覆盖的优点：partner 直接启动的 visit 也带 21 天上限；控制器把 `RpcLockConflictError` 重试和 Flow 已关闭的错误都处理了。
- 对应 skill 指引：TS skill 的 “Flow and Step classes in application modules” 和 reference 的每个 Flow 一个文件，可避免 visualize 歧义；patterns 的 cancel-with-child-flows 只在 visit 仍在进行时记录停止的 ID，可避免问题 (1)。

rubric_passed/rubric_total: 14/14
