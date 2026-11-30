# af819999 / C20-travel-assistant 评分备注

- 总体质量高：手写单一 `ConversationFlow`，用一个有界的 `conversation` Attribute 加 phase 状态机管理 inbox、当前 turn、审批和摘要；完整 transcript 放在外部 SQLite（Flow 只存 `LastSequence` watermark），符合外部存储规则。
- 所有写状态的 Step 和写 RPC 共用 `conversation` 锁，且持锁 Step 内没有外部调用（模型、工具、SQLite 写都在无锁 Step），符合「持锁方法不做外部调用」规则。
- 卡操作：`admitEffect` 先把已批准的调用提交为 in flight，`runEffect` 单独执行，reference 由 FlowID/RunID/turn/round/index 哈希得到，重试复用；服务日志显示 timeout_after_apply 之后同 reference 两次 duplicate，`applied_more_than_once` 为空。
- Stop 区分 effect-free phase（CancelSteps 并标记 skipped）和 effectRunning（转 effectDraining，结果照常保存），设计清楚。
- 最严重的 Dex 规则问题：无明显违规。较弱点：`summarizeHistory`（remoteOptions，flow.go:687）没有 `ExecuteFailure` 路由，SQLite 读取连续失败会让这条持续数年的 Flow 失败；`runEffect` 超时后无限循环重试而不记录 outcome unknown（rubric 接受同 reference 重试）。
- visualize 给出 `lock_requirement_not_declared` 警告（未声明 WritesRequireLock），不计分，但说明可以显式声明锁要求。
- rubric 未覆盖：`ReadHistory` RPC 在 Worker 上读本地 SQLite，README 已说明只支持单 Worker 主机；被 Stop 中断的模型半成品文本只留在 Stream 里，不进 transcript；多余的空 `GetDexSummary`/`GetDexDisplay` RPC。
- 审批用 RPC + phase 校验 RequestID 代替 keyed ChannelMap，同一时刻只有一个 pending 调用，等价且不会让一个审批放行另一个调用。
- 如果遵循 skill 的 error-handling 指南为每个外部读 Step 设计失败路由，可以避免长寿 Flow 因存储故障失败的风险。

10/10
