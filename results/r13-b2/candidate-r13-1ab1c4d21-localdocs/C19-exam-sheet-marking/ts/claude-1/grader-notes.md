# C19 fdc0b6f8 评分说明

- 整体质量高：会话 Flow 用 10 条固定 lane 限流，两个 waiting Channel 应对 1000 条上限，RPC 和结束判断共用 `sessionState` 锁，计数在同一 commit 内随 publish/消费更新；评分作业是独立的顶层 `SheetGradingFlow`（Flow ID 即 grading number），由 Step 经 Client 启动并用 Timer 轮询 durable 等待，符合 skill 中 "child job with its own identity" 的写法。
- 第 5 项没有用 `ForceCompleteIfChannelsEmpty`，而是在锁内检查 Attribute 计数后 `forceComplete`；因为 RPC 在同一锁下、同一 commit 内 publish 并 +1 waiting，且已被 WaitFor 消费但未 Execute 的 sheet 仍计入 waiting，保证等价，判通过。
- 最严重的 Dex 规则问题：`dexcli visualize` 两个 Flow 文件共 22 个 error（`dynamic_resource_access`：Attribute/Channel 定义放在 `src/model.ts` 而非 Flow 文件；`dynamic_wait_condition`；`dynamic_class`：Step 通过构造函数闭包 `() => Client` 调用）。SKILL.md "Complete the vertical slice" 要求交付前修掉所有 visualize error，`typescript.md` 要求资源和 Step 留在 Flow 文件中；rubric 未覆盖此项。
- `AwaitGrading` 每 15 秒轮询一次，单个评分最长 1 小时，会产生数百次 Step 执行和历史；skill `flow.md` 也给出子 Flow 通过父 RPC publish 到 Channel 回报结果的方案，更省；未计分。
- 评分调用的 client timeout 已设置（`AbortSignal.timeout` 65 分钟），并传入 `context.cancellationSignal`，第 10 项完整。
- `acceptSheet` RPC 除计数外还写 `acceptedSheets` 去重表，合理；README 说明了两 Channel 设计和各项假设。
- rubric 遗漏：未对 visualize 失败扣分；未检查轮询开销。
- 服务日志：223 次 ok、11 次 aborted_by_client（开发时停进程），无重复应用、无多引用。

10/10
