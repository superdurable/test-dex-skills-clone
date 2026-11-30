# C20 a95636a1 评分笔记

- 整体质量高：手写 `TravelConversationFlow`，`TURN` 锁串起所有改 turn 状态的 Step 和 `stop_turn`/`decide_approval` RPC，外部调用的 Step（`ModelCall`、`RunReadTool`、`ExecuteWrite`、`Compact`）不持锁；分块 `HISTORY` + `META`/`RECENT` + 摘要区间设计清楚；verify.py 27 项全部 PASS（含超时后同 reference 只扣一次、Stop 时 booking 完成并保留结果、192 条历史分页连续）。
- 最严重的 Dex 规则问题：无明显违规。次要风险：`WriteFailed`（flow.py:279）有重试但没有失败路由，查询服务一直失败时该 Step 重试耗尽可能让这个要活多年的会话 Flow 失败或卡住；`operation_status` 是题目没有给出的查询接口（README 已声明为假设）。
- `dexcli visualize` 的两个 `lock_requirement_not_declared` warning 实际是误报：`turn` 和 `seen-message-ids` 的所有写入方都持有同一把注册锁，只是没有声明 `writes_require_lock`；声明后可让工具证明这一点。
- `Compact` 不持锁写 `META`/`RECENT`，依赖“turn 结束后才调度、此时没有别的写入方”这一隐含不变式，正确但脆弱，rubric 没有覆盖。
- Stop 中断时部分答案文本不保存（只写 stopped 标记），rubric 允许；`turn-events` Stream 提供 start/end 标记区分重试，属于不计分加分项。
- rubric 漏掉的：Flow 级失败路由完整性（长寿命 Flow 中任何 Step 重试耗尽的后果）、`send_message` 去重与队列上限 500 的设计（好）。
- 若遵循 skill 中“每个可能重试耗尽的 Step 都配失败路由”与“共享写入的 Attribute 声明锁需求”的指导，可消除上述两点风险。

10/10
