# C15 grader notes (4c4101a6)

- 整体质量较好：reader/writer 用 `go_to_many` 并行（`flow.py:82-85`），每次 Execute 读一页且 cursor 在 Step input 里，单一 writer 用 `PAGES.for_one()` 按顺序写，最后一页的 `last` 标志当作结束标记，写数和读数分别放在各自分支的 Attribute 里，controller 完整。实际运行写了 1200 条，没有重复写。
- 最严重的问题（第 1 项失败）：`CREDITS` Channel 做背压（`flow.py:20,80-81,99,155`），reader 最多只能领先 20 页。按 services.json，写一页要 25-500 秒，读一页要 1-60 秒，所以 reader 很快就被 writer 的速度卡住。到 2 million 条时，读完只比写完早约 20 页，违背了「旧系统固定日期停用，读取必须尽早完成」这一业务要求，正是 rubric 里写的 "reading waits for writing"。
- 背压的出发点是 run 容量（64 MiB 的 `maxFlowStateBytes`），这一点 rubric 不评分。但另一种做法能兼顾容量又不拖慢读取：把页放进外部存储，Channel 里只传引用。
- 第 2 项：同步 `urllib` 看不到取消信号，但已设 150s 客户端超时（`catalog.py:9`），符合建议。heartbeat 和 method timeout 都是 10 分钟，retry 总时长 24h，有上限。
- 第 6 项：writer 完成时读的是 reader 的 `RECORDS_READ` Attribute（`flow.py:154`）。最后一次 publish 和这个值在同一次提交里，所以值是对的；不过参考答案让结束标记带上总读数，不跨分支读 Attribute，更干净。
- 第 7 项：`StartMigration` 在分支启动前把两个计数清零（`flow.py:78-79`），不算并发写，判通过。
- rubric 没覆盖的优点：`WriteChunk` 每 100 条提交一次进度，并为每条记录 `yield heartbeat`，重试最多重写 100 条，而且是幂等的；controller 的 start 用了稳定的 `request_id` 加 `ignore_already_started`。
- rubric 没覆盖的缺点：写入的进度 Attribute 每 100 条才更新一次，所以有一点滞后。
- 若遵循 skill 中「按业务要求选择吞吐/背压，容量问题用外部存储引用而非限制生产者」的模式指导（drain-channels 模式：reader 自由读，writer 按序消费），第 1 项可避免。
- 评分过程中一次 `find` 误命中了 `/tmp/tds-r13/runs/` 下的 SDK 路径，只 grep 了 SDK API 签名，没有读任何解答内容；之后的 API 核对都改用 PyPI 下载的 1.45.17 wheel。

8/9
