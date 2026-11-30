# C15 da32f860 评分笔记

- 总体质量：设计正确且较扎实。`_Start` 用 `go_to_many` 并行启动 reader（`ReadPages`）和 writer（`ReceivePage`/`WriteChunk`），每次 Execute 读一页、游标放在 Step input，writer 用 `PAGES.for_one()` 单一消费者按顺序逐条写入，`record_number` 作为去重引用；实际运行日志 1200 条按序写入、无重复应用。
- 超出参考答案的亮点：用 `page-acks` Channel 实现 50 页的读前窗口（back pressure），限制了 Channel 积压带来的 Flow state 增长（rubric 中 capacity 不计分，但这是对 2 百万条规模的合理处理）；`WriteChunk` 每 50 条提交一次进度，`records-written` 在运行中可见。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（13 个 error）。每个 Step 都缺 `dex:group` / `dex:explanation`，且 `go_to(self, ...)`（flow.py:112、148、162）让分析器无法解析目标。rubric 不评此项。
- 其他小问题：`_Start` 也写了两个计数 Attribute 的初值 0（分支启动前，无并发，判通过）；writer 从 reader 的 `records-read` Attribute 读取最终读数（与最后一页同一提交，正确但耦合，参考答案把总数放在结束标记里）；writer 用 `force_complete` 而非 `graceful_complete`，此时 reader 已 `dead_end`，无丢失。
- 结束标记合并在最后一页消息的 `last` 标志上而不是单独的 sentinel，属于 rubric 接受的 end flag 写法，顺序保证相同。
- httpx 用异步 client 并设 120s 超时，异步取消可用，满足时间界限要求；模块级全局 `_http` client 只是连接缓存，不承载业务状态。
- rubric 未覆盖：visualize/FDG 元数据、back pressure 设计、重复启动行为（`StartFlowOptions()` 默认，注释写"Request ID derived"但实际没设，有轻微误导）。
- 可避免失败的 skill 指引：`dex-app-builder/references/python/python.md` 的 "Dex Web metadata"（每个 Step 类上方写一行 `dex:group` 和一行 `dex:explanation`，再跑 `dexcli visualize`）以及 `references/fdg-authoring.md` 的 "Resolvable targets"（Python 里不要把裸 `self` 传给 `go_to`）。
- 结果：9/9
