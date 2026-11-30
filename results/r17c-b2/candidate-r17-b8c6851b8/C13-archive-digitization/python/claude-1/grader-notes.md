# 337f38ac / C13-archive-digitization 评分笔记

- 整体质量高：`StartLanes` 用 `go_to_many` 同时启动 `OcrBox` 和 `ColorBox` 两个独立 Step type，每次 Execute 处理一个 box 后 `go_to` 自身并把 box 号加一，box 号放在提交的 Step input 里。
- 暂停用 WaitFor 里的 `Timer.by_duration(60s)`，并且用 `Wait.any_of` 和每个 kind 自己的停止 Channel 竞争。SDK 1.45.18 的 `any_of` 只消费被选中的 Channel，所以 Timer 胜出时停止消息留给下一个 box，不会丢失。
- 停止 RPC 往每个 kind 的 Channel 发消息。下一个 box 的 Execute 在调用服务前检查 `results`，正在运行的 box 不会被取消，两条分支都用 `graceful_complete` 结束。
- 服务 reference 是 `flow_id:kind:box_number`；服务日志里没有重复 apply，也没有一个 key 对应多个 reference。
- 时间预算做得完整：method timeout 45m，后台每 20s 发一次 heartbeat（heartbeat timeout 2m），重试总时长 6h 有上限，用完后走到终止 Step `OcrLaneFailed`/`ColorLaneFailed`，不会重新进入同一个 Step；async httpx 调用随 task 一起取消。
- 最严重的 Dex 规则问题：无。小缺陷是 `stop_digitization` 只在 `*-state == "running"` 时才 publish。如果在 `StartLanes` 提交之前调用 stop，请求会被静默丢弃，但 RPC 仍然返回 `stop_requested=True`（flow.py:212-216）。这个窗口很短，所以第 4 项仍判通过；无条件记录请求（像参考答案那样写一个 Attribute，或直接 publish）就能避免。
- rubric 没覆盖的加分项：支持按 kind 单独停止；有失败分支和 `failed` 状态；第一次 box 的 WaitFor 用非阻塞的 `at_most(1)` 接住开始前就到的 stop。
- rubric 没覆盖的小问题：box 数用完后会多走一次 `OcrBox(box_count)` 才结束，只是用来写 `finished`，不影响正确性；controller 在 Flow 不存在时的异常类型是猜的，没有核实。
- 对应 skill 指引：interruptible 模式要求"RPC 无条件、持久地记录停止请求"，按它做就能消掉上面的竞争窗口。
- 11/11
