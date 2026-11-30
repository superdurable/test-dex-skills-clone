# 819c0909 / C5-supplier-confirmation 评分备注

- 整体质量高：TypeScript 可编译；`dexcli visualize` 在 job.json 里是 `error`（harness 环境缺 TypeScript 编译器，诊断 `typescript_analyzer_failed`，未分析文件），我在 scratchpad 用 `--typescript-compiler` 重跑，`valid: true`、无诊断，因此 visualize 记为 pass。
- 设计没有用 skill 的 Decision with Deadline 配方（AnyOf over Channels + Timer），而是一个加锁 RPC `submitActions` 在同一 commit 里写 `decision`、`cancelingSteps: [AwaitSupplierReply]` 并 `nextSteps` 到下一步；等待 Step 只等一个 48h Timer。按评分规则 2 视为等价机制：同一把 `decision.lock()` 串行化 RPC 与 Timer Execute，已决定后 RPC 直接拒绝，无竞态。item 1/2/11 均按此通过。
- 时钟使用（记录，不扣分）：deadline 由 controller 的 `Date.now()` 在 start 前写入 `placement` Attribute，不是 Dex 时间；WaitFor 用 `deadline - Date.now()` 算 Timer 时长并向上取整到秒，过期则 `skipImmediately`。因 Worker 与 controller 同进程、deadline 固定且 RPC 以同一 deadline 做 hard cutoff，结果等价。
- 无严重 Dex 规则违规。
- rubric 未覆盖的问题：`HandOffConfirmedOrder` 设 `maximumAttempts: 1`，一次暂时故障就记为 `unverified` 并 `forceFail`，已确认订单可能永远没交给 fulfilment，也没有对账路径（避免了重复，但牺牲了送达）。skill 的 Must「让外部效果可安全重复」建议用业务键去重或对账，而不是放弃重试。
- 加锁的 `AwaitSupplierReply` Execute 没有显式短重试预算（skill 建议 locked Execute 给短 retry budget），也不复查 `decision`，依赖取消语义；当前锁设计下正确。
- controller 把同一毫秒内的回复合批，"同时"定义只在单个进程内成立；跨进程退化为提交顺序（定义 (a)），README 已说明。
- 额外做了 SQLite 归档以便 run 被清理后仍可读结果，边界清晰，可接受。
- 没有 Flow timeout：按 skill，Decision with Deadline 接受关闭需要 Worker，未计分。
- 若遵循 skill「Close a reply window with an Attribute lock」中给 locked Execute 设短重试预算，以及 Must 里对外部效果做去重或对账，上述非计分问题可避免。

13/13
