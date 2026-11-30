# ed36f4ee / C20-travel-assistant 评分说明

- 总体质量较高：手写的 `TravelConversation` Flow 把 model 和工具调用放在不加锁的 Step，把状态提交放在加 `conversation` 锁的 Step，各 Step 用 phase 和 `turnId` 检查挡住 Stop 之后才到的结果。预订和取消有独立的 Step，reference 跨会话唯一，重试复用同一个 reference，失败重试用尽后记为 unknown。services-log 里每次 `timeout_after_apply` 之后都是 `duplicate`，没有重复扣款。
- 客观结果：compile 通过；`dexcli visualize` 结果为 error，本 case 不计分，score.json 里按模板记为 `fail`。
- 最严重的 Dex 规则问题（第 2 项）：摘要没有记录覆盖的消息范围。`Conversation` 里只有 `summary` 和不带 sequence 的 `recent` 摘录，所以从状态里看不出摘要覆盖到哪里。summarizer 失败时的 fallback 用 `.slice(-8_000)` 截断，可能丢掉旧摘要和被移出窗口的 turn，这些消息就既不在摘要里，也不在 recent 里。
- 第 7 项失败：Stop 之后，没有开始的调用（等待审批的预订或取消，以及被取消的读工具）没有记为 canceled。history 里只有它的 `tool_request` 和一条 turn 级别的 stopped status。其余 Stop 语义都正确：Flow 不停止，已开始的预订会跑完，结果会保存，Stop 与写状态的 Step 共用锁。
- rubric 没覆盖的优点：完整历史放在 SQLite 外部归档，写入幂等（`ON CONFLICT DO NOTHING` 并做冲突校验），Flow 只持有 `archivedThrough` 游标。审批用不分 key 的 Channel 加锁内 ID 比对，在一次只有一个待审批调用的前提下等价于按 call ID 分 key 的 ChannelMap。
- rubric 没覆盖的缺点：
  - model 收到的 recent 是截断过的摘录（每个 turn 3000/4000 字符），工具结果被压成了 assistant 文本。
  - 归档和读取依赖 Worker 与 controller 在同一台主机上共享 SQLite 文件。
  - `queue` 最多可放 256 条 8000 字符的消息，全在同一个 Attribute 里，会占用较多的单次运行状态。
  - Stop 依赖调用方传入当前 `turnId`。
- 对应的 skill 指引：按 `dex-app-builder/references/core/patterns/ai-agents.md` 第 18 至 19 行，在 small Attribute 里保存 summarized range，并且 summary 与它覆盖的范围一起提交，第 2 项就能避免。按 durable AI agents 模式，Stop 时把没有开始的调用逐个记为 canceled，第 7 项就能避免。
- 8/10
