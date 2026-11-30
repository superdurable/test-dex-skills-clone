# 7f35667c / C13-archive-digitization 评分笔记

- 总体质量高：用 `Join.fork` 同时启动 OCR 与 color 两个分支，`AwaitDigitization` 用 `forAllBranches` 等两条分支都结束后 `gracefulComplete`；编译和 `dexcli visualize` 都通过，没有诊断。
- 每个盒子拆成 Admit -> 处理 -> Pause 三个 Step 的循环，盒号放在已提交的 Step input 里，外部调用的幂等 key 是 `<flowId>:<kind>:<box>`，满足"重启不重做已完成盒子"。
- 停止设计比参考答案更强：`requestStop` RPC 和 `AdmitOcrBox`/`AdmitColorBox` 共用 `stop-requested` 锁，所以停止请求和盒子准入有严格先后；暂停期间还会被 Channel 提前唤醒。不取消正在跑的 Execute。
- 最严重的 Dex 规则问题：`RecognizeBox`/`CorrectBoxColor` 没有设置 `StepOptions`。真实服务调用要 5-20 分钟、期间不发 heartbeat，默认 heartbeat timeout 很短，会把正常的盒子判超时再重试；也没有重试上限（rubric 11 不通过）。README 承认"retries use Dex defaults"，但没有写进代码。
- 遵循 `references/core/step.md` 的 "Heartbeats and checkpoints"（把 heartbeat timeout 调到至少覆盖一次静默调用、同时设 method timeout）和 retry policy 指引（最大次数或总时长），就能避免这个失败。
- rubric 没覆盖的优点：控制器做了输入校验、`requestId` + `IdReusePolicy.DISALLOW` 防止重复启动、遇到 `RpcLockConflictError` 有限次重试，并处理了 Flow 已关闭等错误。
- rubric 没覆盖的小问题：`BeginDigitization` 替两种工作初始化进度 Attribute（只在开始时写一次，不会争用）；Flow 类型名 `DigitizationFlow` 比较泛，但仍算领域名。
- 10/11
