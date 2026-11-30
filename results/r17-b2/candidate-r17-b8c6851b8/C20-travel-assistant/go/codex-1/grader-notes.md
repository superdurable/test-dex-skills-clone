- 整体质量高：手写单个长期 Flow `TravelConversation`，Step 拆分符合 ai-agents 模式：长调用（WriteAnswer、ReadTool、RunMutation、ArchiveTurn 的摘要）不持锁，短的 commit Step（ApplyAnswer、BeginMutation、SaveToolResult、FinishTurn）持 `conversation` 锁，Stop RPC 用同一把锁，所以不会互相覆盖。
- 预订和取消：先由加锁的 BeginMutation 记录 admission，再由无锁的 RunMutation 调服务。reference 是 hash(FlowID, RunID, turn, round)，每次重试都相同，跨对话唯一；24 小时重试用完后记为 `unknown`。日志里 504 之后的重试得到 duplicate 200，没有重复扣款（`applied_more_than_once` 为空）。
- Stop 只取消无副作用的 Step（WriteAnswer、ReadTool、BeginMutation）；已经 admission 的 mutation 跑完，结果由 SaveToolResult 保存。
- 历史放在 bbolt 外部存档里，按 turn 分页，Flow 只持有 `archived_through` 游标；按评分规则 6 可以接受。存档写入先于推进游标的 Dex commit，并且首写为准、可幂等。
- 最严重的 Dex 规则问题：无严重违规。次要问题：
  - ArchiveTurn 在 Step 内通过 Client 读自己 Flow 的 Stream，用来补齐 Stop 时的部分回答。这次读取在 commit 之外，尽力而为；skill `client.md` 建议用 Context 读自己的 Flow。
  - 摘要覆盖的范围没有显式字段（如 summarizedThrough），由 Recent 窗口隐含（Recent[0] 之前的所有 turn）。skill `ai-agents.md` 第 18 行要求把 summarized range 放进小 Attribute。
  - `IDReuseDisallow` 让 Flow 失败后无法为同一员工重开。
- rubric 没覆盖的优点：RPC 幂等键透传、队列长度和字节上限、对工具参数的校验、摘要失败时的降级文本。
- rubric 没覆盖的风险：存档是 Worker 本地文件，README 限定只能单实例运行，多 Worker 部署会丢历史可见性；多余的空 RPC `GetDexSummary` 和 `GetDexDisplay`。
- 快照 RPC 不返回最近已完成的 turn，重载时需要再请求一次 history 页（README 写明 `before=archived_through+1`），业务上满足要求。
- 本次没有失败项，因此没有需要补的 skill 指导。

rubric_passed/rubric_total: 10/10
