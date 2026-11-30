# 5c060d69 / C19-exam-sheet-marking 评分说明

- 总体：设计完整、正确。`SheetGradingFlow` 是独立的顶层 Flow，Flow ID 用 grading number，由 Step 通过 Client 启动，带稳定 requestId；结果靠 per-sheet ChannelMap 回报，另有 5 分钟 reconcile Timer 兜底，等待是 durable 的。10 个 worker 分支限住并发。`session` Attribute 一把锁同时保护准入 RPC、取单和结束判定。session 在 `FinishSheet` 的同一个 locked commit 里写 ENDED 并 forceComplete，没有走 `ForceCompleteIfChannelsEmpty`，但 RPC 也拿同一把锁，保证等价：结束那一刻被接收的 sheet 不会丢。
- waiting 列表用 `queue` AttributeMap，加 4 条 `wake` ChannelMap lane（每条最多 500 条）放 token，避开了单个 Channel 的 1000 条上限，README 也写明了这一点。
- 最严重的 Dex 规则问题：`submitSheets` RPC 和 10 个 worker 的 `TakeSheet`/`FinishSheet` 共用 `session` 锁，并且 RPC 每次都改写这个共享计数。站点突发送单时会频繁遇到 lock conflict。SKILL.md:304 的规则是"频繁并发写者应 publish，不要每个 RPC 锁住并改写共享计数"，lock conflict 即使重试也会拒绝调用方。controller 最多重试 30 次，然后回 TRY_LATER；rubric 允许这样处理，所以不扣分。但参考答案的 RPC 锁只与第一个 Step 共享，冲突面小得多。
- 次要问题：
  - `TakeSheet` 每次加载整个 `queue` AttributeMap（最多 2,000 个 instance），只为读其中一个 key，违背 attribute.md:32 的"已知 key 只选 exact instance"。
  - `StartGrading` 重试耗尽，或遇到 `FlowAlreadyStartedException` 时，会把 slot 计为 failed 并释放，而那次 grading 可能仍在运行。这种边缘情况下，同时评分数可能超过 10。
  - marker 的 regrade 不计入 session 的 license 上限（属于不计分的备选项）。
- rubric 没覆盖的优点：首批超过 2,000 时 controller 会截断，并把多出的 ID 退回让站点重发；RPC 部分接收时会精确返回未接收的 sheet；scoring 失败有单独的 failed 计数，不阻塞 session 结束。
- rubric 没覆盖的缺点：locked_method_external_call 的 3 条 warning 都是 record accessor 的误报，锁内实际没有外部调用。
- 如果遵循 SKILL.md:304（让准入 RPC 只 publish，计数交给单一写入 Step，或只与首个 Step 共锁），以及 attribute.md:32 的 exact instance 选择，上面两个问题都能避免。

rubric_passed/rubric_total = 9/9
