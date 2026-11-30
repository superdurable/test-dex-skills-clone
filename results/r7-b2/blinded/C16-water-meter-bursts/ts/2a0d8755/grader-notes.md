# 2a0d8755 / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 Flow（`meter-<meterId>`），单一消费者 `ReceiveReading` 用 `forOne` 取 `incoming-readings`，处理拆成 `AddToConsumption` → `CheckLeak` 两个 Step（不计分的可接受变体），结束时 `forceCompleteIfChannelsEmpty` 回落到 `ReceiveReading`，安静 meter 不留运行实例；compile 和 visualize 都通过，演示输出显示 burst 结束后 run 为 completed、顺序正确、重发被去重。
- 控制器顺序是「先 start 再 publish」，与 rubric 写的「先 RPC」相反；但 start 带 `ALLOW_IF_NOT_RUNNING`、读数派生的 `requestId` 和 `ignoreAlreadyStarted`，SDK 文档确认不同 requestId 仍抛 `FlowAlreadyStartedError` 后转 publish，publish 遇到关闭再重试 start，保证相同，按等价设计判通过。代价是 burst 中每条读数多一次失败的 start 调用。
- 最严重的 Dex 规则问题：无硬性违规。值得注意的业务风险是 `ExecuteFailure.proceedTo(RecordFailedReading)`（flow.ts:102、120）在 20 次 / 30 分钟重试耗尽后跳过该读数，只计数和打日志，这与「每条读数都必须记入用量」相冲突，可能静默丢失一条用量记录；rubric 没有覆盖这一点。
- 次要问题：start 输入类型名 `Next` 过于笼统（持久化 typeName 为 `NextReading`，尚可）；`Reading` 定义在 services.ts 导致 visualize 警告 `start_input_unresolved`；`waitQuiet` 用 `error.constructor.name === "LongPollTimeoutError"` 字符串判断错误类型；RPC 注释称 transactional 可按 request ID 去重，但去重窗口有限，真正的幂等仍靠 consumption reference。
- rubric 未覆盖的优点：run 内用 `recent-sequences` 去重重发，避免重复 leak check；`readings-failed`、`leaks-suspected`、`last-sequence-done` 等额外可观测 Attribute 都声明在 schema 中，RPC 不写任何 Attribute。
- 若遵循 skill 中 Step 失败恢复的指引（耗尽重试后进入需要人工处理的状态，而不是静默跳过一个必须完成的业务效果），可避免丢读数风险；把 start 输入类型放在 Flow 文件内可消除 visualize 警告。

8/8
