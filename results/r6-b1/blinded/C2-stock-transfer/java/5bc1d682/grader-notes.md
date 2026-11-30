# C2-stock-transfer / 5bc1d682 评分笔记

- 总体质量高：Java 编译和 `dexcli visualize` 都通过（只有 2 个 `start_input_unresolved` warning，原因是 `TransferRequest` 定义在另一个文件，不影响正确性）。
- 流程：`CheckStock` 只读检查后 REFUSED + `gracefulComplete`；四个 stage 各自一个 Step，1 小时 `totalDuration`；每个 stage 的失败路由指向对应的 `Reverse*` Step，倒序撤销包括可能已生效的失败 stage，撤销重试 1 天。
- 幂等：reference 为 `flowId/stage` 和 `flowId/undo-stage`，稳定且各操作不同；撤销通过 `reverseIfApplied(originalRef, reversalRef)` 只撤销已生效的操作，与参考答案的设计等价。
- 状态：`status` Attribute 在 start 时初始化为 IN_PROGRESS，其余 Step 写 COMPLETED/REFUSED/FAILED，并已在 `PersistenceSchema` 中声明；controller 用 `getAttributes` 在同一 Flow ID 上读取。
- 最严重的 Dex 规则问题：无。小问题：`Main` 每个 CLI 命令都在进程内启动一个 Worker（README 已说明生产环境应单独长期运行 Worker）；Step 类为非 static 内部类，风格上可以接受。
- rubric 未覆盖的优点：stock check 自身重试耗尽时走 `MarkCheckFailed`（不做补偿）；撤销本身耗尽时走 `MarkReversalFailed` 并标记 `reversalIncomplete=true`，便于人工对账；start 带 `requestId` 和 `ignoreAlreadyStarted` 去重；关闭顺序是先 Worker，再 Client 和 cache。
- rubric 未覆盖的缺点：检查和扣减之间的并发库存竞争只在 README 中说明，没有处理（题目没有要求）；四个 Step 的 StepOptions 重复写了四遍，可抽成一个 helper。
- 没有失败项，所以不需要指出哪条 skill 指引能避免失败。

rubric_passed/rubric_total: 14/14
