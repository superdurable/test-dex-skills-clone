# 320147de / C13-archive-digitization 评分说明

- 整体质量高：`BeginDigitization` 用 `goToMany` 同时启动 OCR 和 color 两条分支，外加一个 `FinishDigitization` 用 `Wait.allOf(ocrFinished, colorFinished)` 做 join 后 `gracefulComplete`；每条分支拆成 `Admit*Box`（Timer 暂停 + stop 检查）和一个箱子一次的服务 Step，编译和 `dexcli visualize` 都通过且无 diagnostics。
- stop 边界比 rubric 要求更强：`Admit*Box` 持有本分支 progress 锁，`requestStop` RPC 同时锁两把，admission 与 stop 按提交顺序串行；stop Channel 还能唤醒冷却等待（属于 rubric 允许的替代处理）。
- 时间预算正确：box Step 的 method/heartbeat timeout 都是 25 分钟，retry 有 5 次和 3 小时上限，并传入 `context.cancellationSignal`。
- 幂等键用 `(service, runId, boxNumber)` 而不是 rubric 写的 Flow ID；Flow ID 复用策略为 DISALLOW，runId 在同一 run 的重试和重启间不变，按等价机制判为通过。
- 没有发现严重的 Dex 规则违例。小问题：`RecognizeBoxText`/`CorrectBoxColor` 写 `ocr-progress`/`color-progress` 时不拿锁，依赖“同一分支串行、RPC 不写 progress”这一不变量（attribute.md 说明锁是协作式的），目前安全但较脆弱。
- `waitFor` 中用 `Date.now()` 计算到绝对时间 `nextBoxAt` 的剩余时长，只用于 Timer 时长、不用于身份，不违反 primitives.md 关于确定性身份的规则；`Timer.byDuration(0)` 在 SDK 1.45.16 中合法（非负即可）。
- rubric 未覆盖的优点：fake 服务用 SQLite 回执账本模拟服务端去重，并把每客户、每服务的 1 分钟冷却扩展到跨 collection；controller 的 start 用 `requestId` + `ignoreAlreadyStarted` 去重，stop 处理 `RpcLockConflictError` 和已结束的 run。
- rubric 未覆盖的缺点：fake 服务超出“返回固定结果”的要求，引入 SQLite 状态和 `cooldown` 返回分支，增加了复杂度；`stopped-early` 由 `phase === "stopped"` 推导而非单独的 bool Attribute（满足需求）。
- 未失败项，无需对应 skill 指引；若要更稳，可按 attribute.md “Every writer that must be serialized declares the same lock” 给服务 Step 的 progress 写入也声明同一把锁。

rubric_passed/rubric_total: 11/11
