# f7f670c3 / C20-travel-assistant 评分笔记

- 总体质量高：手写 Flow，chunked AttributeMap + META(summary_upto) + RECENT 的分层状态、call_id 作为外部 reference、Stop 只取消无副作用 Step 并由 ResolveStoppedTurn/CommitToolResult 收尾，结构与参考答案一致，所有 turn 写入者共用 `TURN.lock()`。
- 最严重的 Dex 规则问题：无明显违规。`dexcli visualize` 报 `lock_requirement_not_declared`（`turn` 未声明 writes_require_lock），属提示级；所有写者实际都持有同一把锁。
- rubric 未覆盖的缺点：`Summarize` 只从 RECENT（最近 40 条）取材，若一个 turn 产生大量工具消息或连续 Stop（Stop 路径不触发摘要），summary_upto 与 RECENT 窗口之间的消息会同时从摘要和模型输入中丢失（历史本身仍完整）。
- rubric 未覆盖的缺点：Stop 时 partial 答案文本只在 Stream 中，不进入历史；RunWriteTool 允许 4 次重试 + 1 次 reconcile，依赖服务端按 reference 去重（题目已给出该保证，可接受）。
- rubric 未覆盖的缺点：approval Channel 未按 call ID 分键（参考用 ChannelMap），靠 RPC 和 Step 双重校验 call_id+fingerprint 达到同等保证；陈旧决定被消费后重新等待，逻辑正确但略绕。
- rubric 未覆盖的优点：fingerprint 绑定“那个确切请求”的 name+args；SENT/HANDLED 计数让 get_state 的 busy 状态在出队与开 turn 之间也准确；RPC 使用 request_id 实现幂等发送。
- 若遵循 skill 中 `writes_require_lock` 的锁声明指引，可消除 visualize 的锁警告；遵循 sequentially-chunked AttributeMap 模式“从 chunk 读取待摘要范围”，可避免摘要漏消息。

rubric_passed/rubric_total: 10/10
