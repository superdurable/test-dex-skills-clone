# b7fbfaae / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 Flow 对应一个 agreement，`ScheduleExport` 用锚定的 durable Timer，并用 `goToMany` 同时启动导出和下一次等待；ledger reference 由 Flow ID 和 export number 组成；所有写 `agreement-state` 的地方都加锁；controller 覆盖了全部动作。真实服务日志里没有重复记账，也没有出现同一 key 用多个 reference。
- 设计和参考答案不同：没有用 Channel 和 operator-wait Step，而是让 RPC 在 `agreement-state` 锁下检查并认领 slot 或 failure，然后按 Step type 取消 `ScheduleExport` 并直接启动后续 Step（`cancelingSteps`/`nextSteps`）。skill 写明 RPC 可以启动、取消 Step，也写明没有 pending GracefulComplete 时，没有 active Step 的 Flow 仍保持运行。这个设计在持久性、不丢不重和竞争安全上与参考答案等价，所以第 3、7、8 项按“不同机制”通过。
- 最严重的问题（轻微，不扣分）：`exportCount` 只在 controller（`controller.ts:18`）校验，Flow 的 start Step 不校验。直接用 0 启动时，会跑一次 export，然后永远达不到 `allResolved`，agreement 不会结束。
- rubric 没覆盖的点（好）：把 422 rejection 当作业务结果，用 Step input 里的计数和 `goTo` 循环做 3 次尝试；技术错误另走 retry policy 加 ExecuteFailure。retry 预算、method timeout、heartbeat timeout 都明确覆盖 2 小时的调用，并且传了 `cancellationSignal`。RPC 带 `round` 和 export number，旧命令不会误伤新的一轮。
- rubric 没覆盖的点（需注意）：“ledger-uncertain” 类失败禁止 skip，只能 retry。这比需求“retry 或 skip”更严，属于合理的安全取舍，但需求里没有这一条。整个状态放在一个 JSON Attribute 里，所以 RPC 会和短 Execute 发生锁冲突；controller 用退避重试处理（`controller.ts:50-59`）。
- 如果遵循 skill 的 Manual recovery 推荐形态（failure route 进入等待 retry/skip Channel 的 Step），FDG 会更直观，Dex Web 里也能直接看到等待中的 Step。当前形态下，等待中的 failure 只存在于 Attribute 里。
- 客观结果：job.json 里 visualize=error，原因是 harness 环境缺少 typescript 包。grader 在 scratch 副本上带 `--typescript-compiler` 重跑 dexcli v1.48.0，结果 valid=true，无诊断。compile 为 pass。

12/12
