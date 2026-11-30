# C16 b666019a 评分笔记

- 整体质量高：每个 meter 一个 Flow（`meter/flow.go:34`），单一 Channel `readings` 由 `takeReading` 用 `ForOne` 消费，两次服务调用拆成 `recordConsumption` 与 `checkForLeaks` 两个 Step，最后一个 Step 返回 `ForceCompleteIfChannelsEmpty` 并回退到 `takeReading`。
- controller 完整实现 Root Flow admission：先调 RPC，not running 时用 `IDReuseAllowIfNotRunning` + 读数派生的 RequestID + `AlreadyStarted.IgnoreError` 启动，`FlowAlreadyStarted`/`FlowClosing` 时重试 RPC，带有界的 30s 超时和退避。
- 未发现 Dex 规则违规。真实服务被调用，services-summary 无重复 apply、无多 reference。
- rubric 未覆盖的优点：RPC 是 transactional 并带 RequestID，run 关闭后重发也能拿到原确认；`first-sequence` 初始 Attribute 防止活跃 run 中重发的起始读数被再次 publish；controller 进程内按 meter 串行化 admission。
- rubric 未覆盖的瑕疵：`GetDexDisplay` 返回空 map，Dex Web 看不到 done count；`retryConsumption`/`retryLeakCheck` 依赖 `ProceedToOnExecuteFailure`，若默认重试策略不耗尽则这两个 Step 不可达（不影响正确性）；Flow ID 用 sha256 哈希，运维从 ID 无法直接看出 meter。
- RPC 读取 `first-sequence` 做去重，超出“只校验并 publish”的最小职责，但该 Attribute 只在启动时写入、Step 不写不锁，不构成竞争，判通过。
- 无失败项，无需额外 skill 指导。

rubric_passed/rubric_total: 8/8
