# 972751d0 (Java) grader notes

- 整体质量高：每个房间一个长期 `RoomFlow`，ID 段落经正则校验不含 `-`，`rowKey` 能精确拆分；注册用完整详情的 SHA-256 作 Request ID + `ignoreAlreadyStarted` + `DISALLOW`，冲突转为拒绝。
- 第 4 项用了不同机制：房间记录作为 initial Attributes 与 start 原子提交（skills `core/flow.md:32,133`），`startFlow` 返回即已保存，没有 `waitForStepCompletion`；保证等价，判通过。
- key-card Step 不持锁调用供应商，结果在短 Step 中持 `revision` 锁写入并自增，符合 `core/attribute.md:48`；有失败路由，房间保持打开。
- 无严重 Dex 规则违反。小瑕疵：`changeRoom` 的 MARK_CLEANED 在 RPC 中读取 `Instant.now()` 作为清洁时间（业务时间应由设备提供）；`revision` 也被投影（可接受）。
- Rubric 漏项：第 4 项的 "key-card call in the first Step" 失败条件只针对"等待首个 Step"的设计，对 initial Attributes 方案不适用，建议 rubric 明确该替代方案通过。
- visualize 警告 `start_input_unresolved`：start 输入类型在单独文件中，不影响评分。

10/10
