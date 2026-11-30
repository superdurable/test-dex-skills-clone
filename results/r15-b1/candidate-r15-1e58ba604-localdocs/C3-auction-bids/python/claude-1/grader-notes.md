# C3-auction-bids / run 78122862 评分说明

- 整体：结构正确。无锁 RPC 只校验和 publish，单一消费 Step `CollectBids` 按 Channel 顺序写入分块 AttributeMap，30 天 Timer 每次循环都重新注册，保留窗口（41 个 chunk）和 Client 分页读取都对。compile 通过，`dexcli visualize` 失败（9 个 error：`go_to(self)` 和 `go_to(SEALED)` 不是可解析的目标，缺 `dex:group` 和 `dex:explanation`）。
- 最严重的 Dex 规则问题：结束时没有 drain。close 事件之后、`lot-state` 变成 ENDED 之前，`place_bid` 返回 `accepted=True` 的出价，在 `CollectBids`（flow.py:122-123）和 `SealedLot`（flow.py:151-154）里只计入 `late_after_end` 然后丢弃。这违反了"accepted bid must never be lost"。README 承认了这一点，把它当作假设。
- 第 7 项失败：`execute_load_attribute_maps=(CHUNKS,)` 每次执行都加载整个 map（约 2,050 条出价），而 skill 规定已知 key 时只精确加载实例（固定的 `current` 实例）。
- rubric 漏掉的（坏）：`visualize` 失败不计分；`SealedLot` 让 run 永远不结束，靠一个空转的 Step 绕开 7 天保留期，这是设计上的取舍，rubric 没有涉及；出价页先后两次 Client 读取，不是同一份已提交状态，可能读到被删一半的页。
- rubric 漏掉的（好）：`has_timer_fired()` 时如果 Channel 里还有出价，会回到循环而不是直接判为流拍（flow.py:107-108）；controller 对 RESOURCE_EXHAUSTED 的 Channel 满做了退避重试；金额校验排除了 bool/NaN/inf。
- 能避免这些失败的 skill 指引：SKILL.md 关于 close 的规则（ForceCompleteIfChannelsEmpty 是唯一会检查 Channel 的关闭方式，失败时回到等待 Step 把剩下的出价记完），以及 inbound-event-loop 的"Replies after the resolution"；`core/patterns/flow-shapes-and-state.md` 的 Sequentially chunked AttributeMap（只有 `current` 可变并精确加载）和 `core/step.md:183`（"Select the whole map only to enumerate it"）；`fdg-authoring.md` 关于注册 Step 实例作为转移目标，以及 `dex:group`/`dex:explanation` 指令。

rubric_passed/rubric_total: 14/16
