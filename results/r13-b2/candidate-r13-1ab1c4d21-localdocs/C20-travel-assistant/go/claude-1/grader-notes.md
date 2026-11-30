# 7a777f8d C20-travel-assistant 评分备注

- 总体质量较高：手写 Go Flow，调用真实提供的服务，模型调用与提交拆成无锁 `callModel` + 加锁 `commitModelResult`，Stop 不会等模型调用；所有 turn-state 写者共用 `turnLock`。
- booking/cancel 在独立 `runWriteTool` Step，reference = `RunID/callID`，重试复用；服务日志显示 `timeout_after_apply` 后同 reference 得到 `duplicate`，没有重复扣款；重试耗尽后 `failWriteTool` 记录 outcome unknown。
- Stop 设计正确：`InFlight` 标记已批准的写操作，`resolveStoppedTurn` 遇到 InFlight 时 DeadEnd，由 `commitToolResult` 保留结果并关闭 turn。
- 最严重的 Dex 规则问题（轻微）：历史用每条消息一个 AttributeMap instance，而非 skill 推荐的 sequentially chunked 布局；几万条消息时 instance 开销大，且从不归档，活跃状态持续增长（skill 的 Default limits 64 MiB 与 chunked 模式都提示归档旧 chunk）。参考答案同样不删，评分标准未扣分。
- 次要问题：审批用单一 `approval-decisions` Channel + Execute 里校验 callID/fingerprint，而不是按 call ID 的 ChannelMap；旧决定被消费后丢弃，等价但不如 keyed ChannelMap 清晰。
- 次要问题：`dexcli visualize` 报 `lock_requirement_not_declared`，未声明 `WritesRequireLock`；Stream 写错误被 `_ =` 忽略（flow.go:411）。
- 评分标准未覆盖：SendMessage 依赖 RPC request ID 去重，长期会话超过每 run 1000 个 request ID 后旧 ID 被遗忘；Inbox pending 上限 1000。均不计分。
- 若遵循 skill 的 Sequentially chunked AttributeMap 模式与 Attribute 锁声明建议，可避免上述轻微问题。

10/10
