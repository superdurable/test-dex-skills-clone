# 9f985e20 / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 Flow（`meterFlowId` 对 meter ID 做 sha256），start 输入由 start Step `AddConsumption` 处理，后续读数经 transactional RPC `enqueueReading` 发布到 Channel `readings`，唯一消费者 `TakeReading` 用 `forOne()`；`CheckForLeak` 用 `forceCompleteIfChannelsEmpty` 回退到 `TakeReading`，安静的 meter 不留运行。
- controller 完整实现 RPC 优先、not-found 时以 `ALLOW_IF_NOT_RUNNING` + per-reading `requestId` + `ignoreAlreadyStarted` 启动、AlreadyStarted/FLOW_CLOSING 时重回 RPC，与 skill 的 external publishing drain 规则一致。
- 两个服务调用都在 Execute，consumption reference 为 `["<meter_id>",<sequence>]`；services 日志无重复生效（3 次 duplicate 均被服务忽略）。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：RPC 用 `firstSequence` 跳过 start 读数的重发；RPC 设固定 `requestId enqueue:<seq>`，利用关闭后仍可重放 transactional RPC 回复；服务失败后经 Timer Step 重试而非丢失读数。
- rubric 未覆盖的小问题：controller 的 admission 重试无上限（仅靠 stop signal 终止）；进程内 per-meter 串行化只在单 controller 内保证顺序（README 已说明）；RPC 标为 `isTransactional` 并非必需，但无害。
- 客观结果：compile pass；harness 报告 visualize 为 `error` 且 `visualizeFiles` 为空，score.json 记为 fail，但 workspace 中 agent 自己生成的 `.dex-local/meter-readings.fdg.json` 为 `valid: true`，疑似 harness 问题，未计入 rubric。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 8/8
