# C16 dd70811e 评分说明

- 总体质量高：每个 meter 一个短 Flow（`meter-<sha256(meterId)>`），单一消费者 `HandleReading` 用 `readings.forOne()` 按序处理，`forceCompleteIfChannelsEmpty` 带回到自身的 fallback，两个服务调用都在 `execute`，`done` Attribute 由消费 Step 写、Client 读取；compile 和 visualize 均通过，无诊断。
- 控制器顺序与参考相反（先 `startFlow`，`FlowAlreadyStartedError` 时再调 RPC，Flow 不活跃或 closing 时循环重试）。`ALLOW_IF_NOT_RUNNING` + 来自 reading 的 Request ID + `ignoreAlreadyStarted` 齐全；SDK 1.45.16 文档确认 `ignoreAlreadyStarted` 只对相同 Request ID 生效，所以不同 reading 不会被吞掉，保证与参考等价，第 4 项通过。代价是 burst 中每条 reading 多一次失败的 start 调用。
- 最主要的 Dex 规则问题（不计分）：`main.ts:14,30-35` 用进程内的 per-meter Promise 队列（`pending` Map）串行化 admission，违反 skill `patterns.md` "Root Flow admission" 中 "Never add a ... lock ... to serialize starts"；rubric 也说明并发请求的顺序不要求保证。它只在单副本内有效，不影响正确性，但属于多余的协调层。
- 次要问题：consumption 调用把整个 `Reading` 传给 stub，没有显式传 `<meterId>-<sequence>` reference 字符串；按 Reading 中含 meterId 和 sequenceNumber 判定第 3、5 项通过，但较宽松。
- rubric 没覆盖的优点：RPC 也带稳定 Request ID（`publish:<identity>`），重发在同一 run 内去重；codec `decode` 校验输入；README 讲清每 run 计数和失败 run 的恢复局限。rubric 没覆盖的缺点：上述进程内锁；Flow ID 用 hash 降低了运维可读性。
- 若遵循 skill "Root Flow admission"（不加锁串行化 start），可避免那个进程内队列；若参照 drain-channels external-publishing 示例的 publish-first 控制器，可省掉 burst 中多余的 start 调用。

8/8
