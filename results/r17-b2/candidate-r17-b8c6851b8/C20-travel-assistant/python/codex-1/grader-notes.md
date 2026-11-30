# 01c05e64 C20-travel-assistant 评分备注

- 整体质量高：手写 Flow `TravelConversation`，用一个加锁的 `conversation` Attribute 做状态机（phase + turn），短的加锁提交 Step（`AdvanceConversation`、`CommitAnswer`、`CommitToolResult`、`CommitCompaction`）和不加锁的长调用 Step 分开，Stop 和所有写 turn 状态的代码共享 `STATE` 锁，没有互相覆盖的问题。
- 卡操作：审批 RPC 在同一次提交里启动 `ApplyCardOperation`，reference 为 `travel-<runId>-<seq>`，8 次重试都用同一个 reference，重试用尽后记为 `unknown`；services-log 显示 timeout_after_apply 后 duplicate，没有重复扣款。
- Stop：只取消 `GenerateAnswer` 和 `ReadTravelInformation`；进入卡操作后改成 `settling`，结果照样写入记录；待审批的工具调用连同 stopped 标记一起写入记录，审批被清除。
- 历史：近期消息放在 Dex 状态里，旧消息在 compaction 时先写入 SQLite 再截断，按 grader 规则 6 算外部存储；分页读有上限，summary 覆盖到 `archived_through` 为止。
- 没有严重的 Dex 规则违规。
- rubric 没覆盖到的弱点（不扣分）：每个 turn 最多一次工具调用，工具结果之后不带 tools 再调模型，模型一次提出多个工具调用会被直接拒绝，所以“先搜索再预订”要分两轮对话；归档在 Worker 本地 SQLite，多台 Worker 部署时要共享同一个存储（README 已说明）；`get_history` RPC 在 handler 里读外部存储，是只读调用，可以接受，但偏离了 skill 推荐的 chunked AttributeMap。
- rubric 没覆盖到的优点：用 Stream 的 generation/offset/reset 标记区分重试；队列有上限（128 条，背压）；消息长度有上限；只有字面值 `True` 才算批准。
- 对应 skill：如果按 `ai-agents.md` 用 sequentially chunked AttributeMap 存消息，并为每个工具调用分配 call ID（一个 turn 里可以有多次调用），就能去掉上面两个弱点。

10/10
