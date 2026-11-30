# 84662493 (Python) 评分笔记

- 整体正确，代码精简：`go_to_many` 同时启动 `FetchPage` 和 `WritePage`；页号和累计读数都在 Step input；一个 Channel、一个 `for_one` writer；writer 每写一条发一次 heartbeat，作为 checkpoint 续写。
- 超时设置：export Step 的 `execute_method_timeout` 和 `heartbeat_timeout` 都是 70s，调用自身另有 65s 的 `asyncio.wait_for`，满足 item 2。
- 结束标志在最后一页上（`last`）。判断条件是一页不满 500 条；总数正好是 500 的倍数时，会再发一个空的最后一页，writer 也能正确完成。属于接受的替代方案。
- 写入数用 `first_number - 1 + len(records)` 推算，不读 Attribute。只有 writer 写 `records-written`。
- 没有 Dex 规则违规。
- rubric 没覆盖的问题：
  - 用"一页不满 500 条"推断最后一页，依赖 export 的页大小契约，没有用 export 自己的 has-more 信号。
  - writer 的 method timeout 9 小时、重试总时长 46 小时，偏大但无害。
- 无失败项。

rubric_passed/rubric_total: 9/9
