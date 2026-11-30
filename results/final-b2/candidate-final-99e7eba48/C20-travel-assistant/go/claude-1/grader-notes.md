# 048cdebc (Go, hand-written Flow)

- 总体质量高：一个员工一个长期 Flow，分块 AttributeMap 历史永不删除，摘要有 UpToSeq 范围，模型选择在回合开始时拷贝，审批绑定 approvalID 加 digest，预订引用 = hash(FlowID|approvalID)，超时重试复用引用，最终记 unknown。
- 最严重的问题：applyApprovalDecision 在整个预订调用和重试期间持有 turn locks，StopAnswer 需要同一把锁，所以预订进行中 Stop 一直 lock conflict。控制器只在 30 s 的 HTTP ctx 内重试，而预订最多约 70 s，Stop 会丢失，预订结束后 generateAnswer 继续回答。正是题目强调的“预订服务超时”场景下 Stop 失效。
- 次要：generateAnswer 的上下文取 max(NextSeq-40, UpToSeq)，未摘要消息在 41 到 60 条之间时中间一段既不在摘要也不在输入里（压缩策略不计分）；只读工具在 generateAnswer 内执行后才持久化调用记录。
- rubric 漏掉：没有检查 Stop RPC 在效果 Step 运行期间能否立即被记录（锁范围问题）；这里只能通过“Stop 立即结束回答”读出。
- 失败原因分类：
  - item 7: `agent-slip`：skills 写明了规则：core/attribute.md:48 “Keep lock scope narrow. Do not hold a lock across a long wait”，core/step.md:138 “Locks stay held through retry backoff ... A writing RPC that needs the lock gets a lock conflict for that whole time”，core/patterns.md “Stop a turn with canceling steps” 要求 Stop RPC 记录 stop request，工具 Step 结束时读取它。
- 9/10
