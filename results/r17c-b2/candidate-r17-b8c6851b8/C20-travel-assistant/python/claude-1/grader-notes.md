# d287a0c4 / C20-travel-assistant 评分备注

- 总体：手写 Flow，结构清楚，接近 skill 的 Durable AI agents 形状：长调用（CallModel、RunReadTool、RunBooking、Summarize）不持锁，各自后接持 `TURN` 锁的 commit Step；Stop 是持同一把锁的 transactional RPC，只取消无外部副作用的 Step，已 admitted 的预订由 CommitToolResult 收尾。真实调用了提供的服务，日志里 504 `timeout_after_apply` 后用同一 reference 重试得到 `duplicate`，没有重复扣款。
- 最严重的 Dex 规则问题（rubric 没有覆盖）：`CallModel` 和 `Summarize` 有 `maximum_attempts=5` 但没有 failure route（flow.py:147-148、286-287）。按 skill（SKILL.md "Execute ... otherwise the Flow fails"），模型服务一次稍长的故障或一个 4xx 就会让这个要活好几年的会话 Flow 失败、关闭。参考答案用 `RecordModelFailure` 和摘要失败 commit 路由处理这种情况。
- 第 2 项失败：`append_messages` 在写入 `TAIL`/`HISTORY`/`RECENT` 前把每条消息裁到 1500 字符（flow.py:52、61）。长回答、长用户消息、航班搜索结果在分页历史中被永久截断；裁剪应只用在模型输入上。第 8 项不重复扣分。
- 其他可接受的不同机制：审批用单个 `approvals` Channel 加 `request_id` 匹配（RPC 在锁内校验，AwaitApproval 丢弃过期决定），而不是按 call ID 分键的 ChannelMap，效果等价；预订 reference 是 `flow_id:t{turn}:r{round}`，在 RunBooking 之前提交，每次重试相同、跨员工唯一。
- 小问题：每次模型回复只保留第一个 tool call（`calls[:1]`，flow.py:160），其余被丢弃；`RunBooking` 用 12 次重试而不是单次尝试，因为复用同一 reference 所以可以接受。
- `dexcli visualize` 失败（11 个 Step 缺少 `dex:group` 和 `dex:explanation` 指令），本 case 不计分；`Summarize`/`CommitSummary` 的 unreachable 警告是因为 `go_to` 写在辅助函数 `finish_turn` 里。
- rubric 漏掉的：Execute 重试耗尽后的失败路由（对长期会话很关键）；消息内容被截断这类"部分删除"在第 2 项的 Fail 列表里没有点名。
- 能避免失败的 skill 指引：ai-agents.md "Tools"一节的 "Exhausted retries become an explicit failure result or recovery Step"，以及 SKILL.md 第 141 行的 failure route 规则（修模型调用失败）；ai-agents.md "Keep the conversation in Dex" 加上 SKILL.md Default limits 里 "Data that cannot fit stays in an external store, and the Flow keeps references"（用引用代替截断）。

9/10
