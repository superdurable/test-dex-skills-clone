# 439af5d8 (TypeScript) grader notes

- 整体质量高、最接近参考设计：单 Step `HandleReading`，可选输入（start reading 跳过等待，否则 `readings.forOne()`），处理后 `forceCompleteIfChannelsEmpty` 回到自己；RPC 只 publish。
- Controller 正确：RPC 先行，not running/closing 时 `ALLOW_IF_NOT_RUNNING` + 由完整 reading 派生的 requestId + `ignoreAlreadyStarted` 启动，AlreadyStarted 时重试 RPC。另外在进程内按 meter 串行化 admission（Promise 链），对单 controller 进程有效，多进程时无效，但 rubric 不要求。
- 小问题：重试循环 `for(;;)` 无上限；`completed` 用 `doubleCodec` 计数（应为整数）；Attribute 名 `completed` 略泛；consumption stub 只收 Reading，没有显式构造 reference（Reading 含 meterId + sequence，算通过）；没有 `GetDexSummary/Display`。
- 未发现 Dex 规则违规。
- 无失败项。

8/8
