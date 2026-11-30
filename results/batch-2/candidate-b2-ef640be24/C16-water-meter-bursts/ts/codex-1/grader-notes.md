# 542936b5 (TypeScript) 评分笔记

- 整体正确且非常精简：单 Step `ProcessReading`，使用 `optionalCodec`。start 读数跳过等待，其他读数用 `forOne`。处理完用 `forceCompleteIfChannelsEmpty` 回到自身。
- Controller 先 RPC（带 requestId），not-running/closing 时以 `ALLOW_IF_NOT_RUNNING` + requestId + `ignoreAlreadyStarted` 启动，AlreadyStarted/Closing 后再 RPC。`for(;;)` 没有上限，closing 时也没有退避，可能空转，但业务上不丢读数。
- 额外在进程内按 meter 串行化 admission（`pending` Map），属于补充，不违反规则。
- 服务 stub 只传 `Reading`，没有显式 reference，注释里只提到 leak check 的幂等，没提 consumption reference。判为通过（与 07ee40ac、e64902f6 一致），但意图表达不清。`completed` 用 `doubleCodec` 计数，类型选得不好，但不影响正确性。
- 失败项：无。
- 8/8
