# 19a02e53 / C13-archive-digitization 评分笔记

- 整体质量高：`StartDigitization` 用 `Join.fork` 一次 `goToMany` 并行启动 `ProcessOcrBox` 与 `ProcessColorBox`，每个 Step 只处理一个 box 并 `goTo` 自己推进；`AwaitBothKinds` 用 `forAllBranches` 等两条分支结束后 `gracefulComplete`，比 reference 的双 `GracefulComplete` 更显式。
- 暂停：box>0 时在 `WaitFor` 里用 `Timer.byDuration(60s)`，并与 stop 唤醒 Channel 做 `anyOf`，stop 时不必等满 1 分钟（不计分的可接受替代）。
- 停止：RPC 持久化写 `ocr-stop-requested` / `color-stop-requested` 并加 `lockAttributes`；下一 box 的 Execute 在调用服务前检查，写 `state=stopped` 后 `endBranch`，不取消正在跑的 box。
- 幂等：服务调用带 `${flowId}:<kind>:<box>` idempotency key；box 号走 Step input，done 计数与下一步决策一起提交。
- 时间预算：method timeout 与 heartbeat timeout 均 30 分钟，重试 3 次并有 totalDuration 上限；失败时 `ExecuteFailure.proceedTo(Record*Failure)` 只结束该分支，设计合理。
- 最严重问题（轻微，非 Dex 规则违规）：stop RPC 只在 `*-state === "running"` 时生效；若 RPC 在 `StartDigitization` 提交前到达，请求被静默丢弃但仍返回 "accepted"。
- 另一小点：`StartDigitization` 写 `*-stop-requested` 未声明与 RPC 相同的锁（visualize 无告警，影响有限）。
- rubric 未覆盖的优点：per-kind 停止、failed 状态报告为 stoppedEarly、Client 读 Attribute 在 Flow 关闭后仍可用、start 用 requestId + DISALLOW 幂等。
- rubric 未覆盖的风险：2000 box x 2 kind 的 history 规模未验证（README 已自述）。
- 相关 skill 指引：interruptible 模式（持久 stop 标记 + 下一 Step 开头检查）与 parallel/Join 模式均被正确遵循，无失败项。

rubric_passed/rubric_total: 11/11
