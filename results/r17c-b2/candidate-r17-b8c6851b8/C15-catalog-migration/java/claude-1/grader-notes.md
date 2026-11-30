# C15 run 59a53569 评分笔记

- 总体质量高：一个 Flow，StartMigration 用 GoToMany 同时启动 reader（ReadPage 循环，每次 Execute 读一页，cursor 和页号在 input 里）和 writer（AwaitPage `forOne` + WritePage 按 100 条分块顺序写）。真实调用了提供的服务，日志显示 1200 条全部 applied，没有重复。
- 设计和 reference 不同：页数据放在 Dex 的 `pages` AttributeMap 里，Channel 只传页号；最后一页带 `last` 标志，相当于 end marker。publish 和写 map 在同一个 commit 里，FIFO 保证顺序，保证与 reference 等价，所以 item 1、5 通过。
- 没有发现违反 Dex 规则的严重问题。WaitFor 只读 Attribute；中断和取消按 Java skill 的做法处理（恢复 interrupt 标志并返回 deadEnd）；导出 Step 的 heartbeat timeout 是 5 分钟，大于 1 分钟。
- 值得注意（rubric 不计分）：reader 有 back pressure，积压到 300 页或 24 MiB 就等 writer 释放页面。这样能守住 64 MiB 的 state 预算，代价是 writer 慢时读取会被拖慢，和"尽早读完"有张力。rubric 明确容量问题不计分。
- 重试 totalDuration 是 30 天，有上限但很长，永久失败会挂很久才暴露。
- Java 是阻塞 I/O，无法响应 cancellation；export 设了 150s、write 设了 30s 的 client timeout，符合建议。
- reader 在 back pressure 时如果已有旧的 page-freed 通知待处理，可能多读一页，缓冲上限只是软上限，影响很小。
- rubric 没覆盖到的好的一面：写入分块并逐条 heartbeat，Start 用稳定的 requestId 加 ignoreAlreadyStarted，同一编号换 branch 返回 409。
- 没有失败项，不需要补 skill 指引。

9/9
