# C16 fbb5015e 评分笔记

- 整体质量高：完全按 skill 的 "Drain an external Channel" 模式实现。Flow ID `meter-<meter_id>`，单一 Channel `readings`，唯一消费 Step `AddConsumption`（`for_one`），`CheckLeak` 以 `force_complete_if_channels_empty` 加回到 `AddConsumption(None)` 的 fallback 收尾，安静的 meter 不留运行中的 run。
- controller 采用 start-first：每条 reading 的 Request ID `start:<meter>:<seq>` + `ignore_already_started=True` + `ALLOW_IF_NOT_RUNNING`；AlreadyStarted 时用 `publish:<meter>:<seq>` 调 RPC；run 刚关闭（`FlowNotActiveOrNotFoundError`/`FlowClosingError`）时重新 start；几次仍失败就抛错让网关重发。顺序与 rubric 写的 RPC-first 相反，但与 baseline skill（`core/patterns.md` Drain an external Channel，`python/patterns.md`）给出的写法一致，保证相同，判为通过。
- 最严重的 Dex 规则问题：无。
- 小问题（不计分）：`LEAKS_FOUND.get(context) + 1`（flow.py:64）没有对未设置值做默认处理，若 SDK 对未设置的 int Attribute 返回 None，发现泄漏时会 TypeError（fake 服务永远不报泄漏，所以 demo 跑不到）；done count 用不断增长的 `handled-seqs` 列表取长度，单次 burst 规模下可以接受，但不如一个计数 Attribute 简洁。
- `publish_reading` 在 RPC 中抛 `ValueError` 做校验，没有写任何 Step 读或锁的 Attribute，符合规则。
- rubric 遗漏：item 4 只写了 RPC-first 一种控制器顺序，而 skill 现在推荐 start-first；建议把 start-first 列入可接受的替代写法，避免评分分歧。
- 无失败项，无需对应的 skill 指引。

rubric: 8/8
