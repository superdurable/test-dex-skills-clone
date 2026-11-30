# c0449435 / C3-auction-bids 评分笔记

- 总体质量高：Inbound event loop 结构正确（`place_bid` 只校验并 publish，无锁；`CollectBids` 是 `bids` 唯一消费者和历史唯一写入者；`AnyOf(BIDS, CLOSE, Timer)` 声明顺序正确；`FinishAuction` 用 `force_complete_if_channels_empty(BIDS)` 并回到 closing 模式排空）。compile 和 visualize 均通过。
- 亮点：`ExpireLot` 在持有 `lot-state` 锁的 Execute 里检查 `BIDS.size`/`CLOSE.size`，与 `end_auction`（同锁、transactional）互斥，类似 skill 的 "Close a reply window with an Attribute lock"；比参考答案更严谨（参考的 `EndUnsold` 用 `graceful_complete`，不排空晚到的出价）。
- 最严重的 Dex 规则问题（轻微）：`CollectBids.execute`（flow.py:139-141）用 `if not batch` 推断 CLOSE 获胜，违反 skill "Execute asks which Condition won; it never infers the winner from an empty result"。三条件下行为正确，但写法不合规（参考答案也有同样写法）。
- 次要问题：`end_auction` RPC 写 `lot-state`/`closing-note`，偏离 "RPC only validates and publishes" 规则；但它和 `ExpireLot` 共用锁，属于 reply window 模式的合理组合。`ExpireLot` 的 retry 预算缺少单次 attempt timeout（skill 要求三项都显式给出）。
- 竞态边角：`place_bid` 无锁读 `lot-state`，在 `ExpireLot` 快照之后提交的出价会被排空记录，但 lot 仍以 unsold 结束；skill 的 CloseInactive 回退是重新打开等待（重启 30 天）。窗口很窄，不影响"accepted bid 不丢失"。
- rubric 漏掉的点：分页 token 是相对最新出价的页号（app.py:130），出价持续进入时翻页会漂移、出现重复；skill 的 chunked AttributeMap 用固定宽度 chunk token，页面不可变。rubric 第 9 条没有要求 token 稳定，所以判 pass。
- rubric 第 8 条要求"state field 记录 oldest kept chunk"：方案从 `TOTAL` 确定性推导，保证相同，判 pass。
- `bids_page` 分两次 `get_attributes` 读取（先 head 后 chunk），非同一快照；最坏只会少返回已被删除的旧 chunk，可接受。
- 若遵循 skill "Idle Timer with Resolution" 的 "ask which Condition won" 和 "Sequentially chunked AttributeMap" 的 chunk token 分页，可避免上述两处瑕疵。

rubric_passed/rubric_total: 16/16
