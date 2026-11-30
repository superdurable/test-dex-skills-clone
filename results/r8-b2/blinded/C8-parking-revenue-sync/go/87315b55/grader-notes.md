# 87315b55 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个长期运行的 `ParkingAgreementFlow`，`assignExport` 用锚定的绝对 deadline 加 durable Timer 排程，`GoToMany(assignExport, sumTakings)` 同一决策启动导出与下一次等待，节奏不受导出耗时影响；编译与 `dexcli visualize` 均通过。
- 与参考答案的机制不同但等价：run-now/skip 用一个唤醒 Channel 加锁内的 `Override` Attribute（RPC 校验 slot 编号），失败导出用 AttributeMap 存待决项，operator 的 retry/skip 由 RPC 直接 claim 并以 `NextSteps` 回到 `bookExport`，没有 operator-wait Step；`DeadEnd` 让 Flow 在无活动 Step 时保持打开，符合 SDK 文档。
- 并发保护：所有写 `failed-exports` 的 Step/RPC 都声明 `agreementState` 锁，起到 whole-map coordination lock 的作用；再加上 `Round` 校验，retry 与 skip 同时到达只会接受一个，也不会留下消息影响下一次失败。
- 最严重的 Dex 规则问题：无硬性违规。较弱的一点是 `agreement` 与 `failed-exports` 没有声明 lock requirement（`dex.WritesRequireLock()`），`dexcli visualize` 报 2 个 `lock_requirement_not_declared` warning；实际所有写者都持同一把锁，因此只是可验证性问题。
- 次要问题：用 `agreementState` 这把粗粒度锁同时保护调度与所有失败项，operator 决策会与调度/记账 Step 互相 lock conflict（controller 已做有界重试）；按 skill 的 Locks 规则，用 exact instance lock 或独立的 singleton bool 锁会更清晰。
- rubric 遗漏（好的方面）：重试复用冻结的金额与窗口；`HasTimerFired` 处理遗留唤醒；RPC request ID 在 lock-conflict 重试间保持不变；关闭后通过 Client Attribute read 读取最终状态。
- rubric 遗漏（坏的方面）：`HeartbeatTimeout` 设为 2h+1m，实际上关闭了心跳检测，Worker 卡死要等满 2 小时才被发现。
- 若遵循 skill 的 `verification-handoff.md`/`testing.md` 中关于 declared lock requirements 的建议，可消除上述 visualize warning。
- 12/12
