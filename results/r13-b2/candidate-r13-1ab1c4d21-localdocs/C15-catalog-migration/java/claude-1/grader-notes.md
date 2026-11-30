# a915d253 / C15-catalog-migration 评分说明

- 整体质量高：Java 实现用 `GoToMany` 同时启动 reader（`ReadExportPage`，每次 Execute 读一页，cursor 在 Step input）和 writer（`TakeNextPage` 用 `forOne()` 取 Page，`WriteRecords` 每次写 50 条、余下记录放在 Step input 里继续），调用的是提供的真实服务，request log 显示 1200 条写入无重复。
- 结束标记用最后一页的 `last=true`（属于 rubric 允许的 end-flag 写法），writer 写完最后一页才 `forceComplete(Progress)`，并额外核对 read == written。
- 超时配置正确：export Step 的 heartbeat timeout 和 method timeout 都是 5 分钟，大于一分钟；retry totalDuration 6h 有界；HttpClient 另设 3 分钟请求超时（Java 阻塞 I/O 有 client timeout，符合推荐）。
- 取消处理遵循 skill：`isCancellationRequested()` 检查与 `InterruptedException` 后恢复中断并 `deadEnd()`。
- 加了 rubric 没要求的 back pressure：未写记录超过 100,000 条时 reader 在 WaitFor 用 5 秒 Timer 等待（只读 Dex Attribute，不碰外部系统），控制了 Channel 积压和 Flow 状态大小，这是对 2M 规模的合理处理（rubric 说 capacity 不计分）。
- 跨分支只读对方的计数 Attribute（reader 读 records-written 做背压，writer 读 records-read 做核对），写入各自只由本分支完成，没有 read-modify-write 竞争。
- 唯一失分（item 8）：控制器没有调用 `client.waitForFlow(flowId)` 并用 `getSingleOutput(Progress.class)` 解码完成输出，只通过 Attribute 和 status 报告；按 skill `java/primitives.md` 中 "Wait for the end | client.waitForFlow" 一行就能避免。
- 最严重的 Dex 规则问题：无实质违规；控制器缺少等待完成输出属于交付不完整。
- rubric 没覆盖的：background back pressure 设计与 read == written 的 `forceFail` 守卫（好的方面）；`WriteRecords` 记录了 heartbeat 但重试时不从 checkpoint 续写，依赖下游按 record_number 去重，可接受。
- 8/9
