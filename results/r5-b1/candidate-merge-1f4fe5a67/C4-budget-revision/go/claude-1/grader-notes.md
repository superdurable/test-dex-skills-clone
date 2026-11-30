# f1625bed (Go) grader notes

- 整体质量高：业务行为完整，三个 stage 各自是独立 Step 且 `MaximumAttempts: 2`，每个 stage 的 `ExecuteFailure` 都有记录 failed 的路由，报告是 completion output 加 `Report` Attribute，controller 用 `WaitForFlow` + `GetAttributes` 读取。
- 设计和参考不同：没有用 token Channel 的 critical section，而是"单一 applier 链"——检查分支把结果发到 `ReadyAdjustments`，只有一个 `awaitReadyAdjustment` 链按到达顺序 `ForOne` 取出并执行 open/compute/save，再回到等待。因为只有一条链，互斥成立，失败和 withdrawn 都会让链继续，所以按"不同机制、同等保证"判 2、4、5、7 通过。
- 这个设计的代价（rubric 没扣分）：check 失败也要排队经过 applier 才记录；计数器 join 依赖"单写者"这一隐含不变量，未来若有人加第二条 applier 会悄悄破坏互斥和计数。skill `dex-app-builder/references/core/patterns.md#critical-section` 推荐的 token 模式更显式。
- `awaitReadyAdjustment` 和各 record Step 没有 `ExecuteFailure` 路由，但只做 Dex 内部写入，与参考答案的 release Step 一致，不算违规。
- 没有发现 Dex 规则违规；WaitFor 纯净，没有取消 section 内 Step。
- rubric 遗漏：没有检查"单一 applier"这类替代设计；第 5 项要求"同一个 Execute 内释放"，对这种无 token 设计只能按等价判断。
- 无失败项。

14/14
