# 8357446c / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 `ParkingSyncAgreement` Flow，锚定式 6 小时 Timer（`due` 累加，不随导出耗时漂移），`GoToMany` 同时启动导出和下一次等待；编译和 `dexcli visualize` 均通过（仅一个 `lock_requirement_not_declared` warning，实际所有写者都持 `State` 锁，未声明 `WritesRequireLock`）。
- 人工恢复未用"等待 Step + 按导出号 keyed ChannelMap"，而是 `recordFailure` 记录原因后 `DeadEnd`，由 `ResolveFailedExport` RPC 在持 `State` 锁的同一 commit 里校验 `Failures[n]` 与 round、删除并通过 `NextSteps` 启动重试或跳过。按 SDK `DeadEnd` 文档 Flow 保持运行，保证等价（每个失败最多一个决定、无残留消息），判为通过。
- run-now/skip 合并为一个 RPC `ChangeNextExport` + 单 Channel `scheduleWake` + `Pending` Attribute；Timer 抢先时 Execute 在锁内处理已提交的 `Pending`，残留唤醒消息会被重新等待吸收，设计正确。
- 时间预算到位：`bookTakings` 方法超时和心跳超时 2h1m5s，`TotalDuration` 7h 覆盖三次慢调用，`ctx` 传入 HTTP 请求并有 2h5s 客户端超时。
- 参考号 `parking:<sha256(FlowID)>:<n>` 稳定；takings 先在独立 Step 读出并冻结到 `Export.Amount`，重试不会重读改变金额。services log 无重复 apply、无多参考号。
- 最严重的 Dex 规则问题：无实质违规；轻微点是 `State` 为单个大 JSON Attribute，所有 Step 与 RPC 共用一把锁，并发 RPC 需靠控制器的锁冲突重试循环（`main.go:176-190`）。
- rubric 未覆盖：`scheduleExport.WaitFor` 用 Worker 时钟 `time.Until(due)` 计算 Timer，Worker 与 Server 时钟偏差会带入调度；RPC 的 `At` 也用 Handler 时钟（skills 允许）。另外 Flow ID 直接用 agreement ID，未加前缀，可接受。
- 若遵循 skills 中 "Locks" 与 visualize 提示声明 `dex.WritesRequireAttributeLock`，可消除该 warning。
- 12/12
