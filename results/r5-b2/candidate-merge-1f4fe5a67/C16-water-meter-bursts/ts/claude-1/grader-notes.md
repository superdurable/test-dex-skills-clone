# c2b8b581 (TypeScript) grader notes

- 结构正确：Flow ID = meterId，`AwaitNextReading` 是唯一 consumer，`AddConsumption` → `CheckLeak` 两个 Step，所有路径都以 `forceCompleteIfChannelsEmpty(readings, fallback AwaitNextReading)` 结束。controller 是 start-first（`ALLOW_IF_NOT_RUNNING` + requestId + `ignoreAlreadyStarted`），处理 NotActive/Closing。
- 无 rubric 失败项。visualize 有一个 warning `start_input_unresolved`（Reading 类型定义在另一个文件），不影响评分。
- rubric 未覆盖的风险（lost effect）：`meter-reading-flow.ts:63-65` 把 `sequence <= lastSequence` 的 reading 当作重复，跳过 consumption 和 leak check。同一 run 内后提交的较小 sequence 会因此被丢弃，例如并发请求，或首发未到达、晚于更大 sequence 的重发。consumption 服务本已按 reference 去重，这个检查多余。skill 要求按业务 ID 做幂等（`channel.md:31`），并说明 Channel 顺序是 publish 提交顺序，业务顺序需要自己的机制（`patterns.md` Drain an external Channel）。
- rubric 未覆盖：`RecordConsumptionFailure` 在重试耗尽后记录失败并继续，这个 reading 就不会进入 consumption record。有 `failed-count`/`last-failure` 可见，但违背"每个 reading 都必须记账"，应该停住或转人工。
- 失败项：无。

rubric_passed/rubric_total: 8/8
