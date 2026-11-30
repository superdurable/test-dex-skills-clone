整体质量中等：fieldwork 是 top-level Flow，有稳定 ID 和 30 天 Flow timeout。study 用一个长达 32 天的 Polling Execute 等所有 child，flow.md:108 允许这种做法，所以 items 4/5/6 判通过。
最严重的 Dex 规则风险：轮询太密。每秒对最多 500 个未结束的 fieldwork 逐个调 describeFlow，持续数周，Server 负载很重。
另外，"已由 study 停止" 只记在 heartbeat 检查点的 quorumReached 里，违反 step.md:164 "Never use a checkpoint as the only record of an external effect"。崩溃后如果检查点丢失，被停掉的 fieldwork 会被报告成 failure。这个窗口很窄，没有判 item 6 失败。
rubric 没覆盖的：轮询间隔和 Server 负载、检查点作为唯一记录。fieldwork 立即完成，没有体现"运行数天到数周"，作为简化版可以接受。controller 的每个命令都会启动一个 Worker。
没有失败项。
9/9
