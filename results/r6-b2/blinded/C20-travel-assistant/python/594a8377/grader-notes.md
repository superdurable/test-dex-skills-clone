# 594a8377 / C20-travel-assistant 评分笔记

- 总体：手写 Flow（`TravelConversation`，dex-python-sdk 1.45.17），设计完整、严谨：分块 AttributeMap 保存全部历史、`summary_through_seq` 明确摘要范围、Stop 只取消无副作用 Step 并由 `ResolveInterruptedTurn` 收尾、扣卡 Step 使用 `flow_id:call_id` 引用 + SYNC + NOT_STARTED/lookup 对账。compile 和 visualize 均通过（2 个 `unused_resource` warning，不计分）。
- 最严重的 Dex 规则问题：摘要在 `append_messages` 中同步执行（flow.py:97-100），运行在持有 `turn`/`conversation`/`history[current]` 锁的 Step 内。当前 fake 摘要是纯字符串拼接所以无害；若换成真实模型摘要，Stop RPC 会因锁冲突被阻塞且摘要不可取消。skill「Stop a turn with canceling steps」要求只取消无副作用工作（参考答案把摘要放在无锁 Step 并另设 commit Step）。
- 与 skill 的偏离但保证等价：审批用单个 `approval-decisions` Channel 而非按 call ID 键控的 ChannelMap（skill「Approvals and questions」）；靠 RPC 在锁下校验 `approval_id` 且 `AwaitApproval` 再次校验，过期决定会被消费丢弃，绑定保证成立。
- 扣卡工具重试 4 次（复用同一引用），依赖服务按引用幂等；skill 建议非幂等写默认一次尝试。题目说服务接受调用方引用，rubric 允许复用引用的重试。
- rubric 未覆盖：Stop 与已完成的 `RunReadTool` 竞争时，可能同一 call 既写入 "Canceled" 又写入真实结果（只读工具，无害）；`CallModel` 重试会重复写流 delta（`StreamEvent.attempt` 可区分）；多年 Flow 的 Step 历史累积未做 rollover（README 已说明）；`stop_answer`/`decide_approval` 锁冲突靠 controller 有界重试。
- 若遵循 skill「Durable AI agents」中把模型/摘要调用与提交拆开、调用不持锁，即可避免上述摘要持锁问题。

rubric_passed/rubric_total = 10/10
