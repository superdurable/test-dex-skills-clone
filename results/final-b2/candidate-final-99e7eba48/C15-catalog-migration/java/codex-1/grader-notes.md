# b9133002 (Java) 评分笔记

- 整体正确：`BeginMigration` 用 `goToMany` 同时启动 `ReadPage` 和 `AwaitPage`；reader 每次 Execute 读一页，页号在 Step input；一个 Channel、一个 `ForOne` 消费者；`WriteRecord` 每次 Execute 写一条，用 Step input 里的 index 推进，所以重试只会重复同一条记录。
- export Step 的 `executeMethodTimeout` 和 `heartbeatTimeout` 都是 70s，超过一分钟；export Step 的重试总时长按 5 次乘单次时长来设。
- 结束标志在最后一页消息上（`last=true`），属于接受的替代方案；writer 写完最后一条记录后才 `gracefulComplete`；空的最后一页由 `AwaitPage` 直接完成。
- 没有 Dex 规则违规。
- rubric 没覆盖的问题：
  - 当前页放进 `current-page` Attribute 再逐条写；每写一条记录就提交一次，提交次数多，但正确。
  - reader 从 `records-read` Attribute 读累计数，而不是放在 Step input 里。只有 reader 写它，不扣分。
- controller 的 Flow ID 是 migration number 的 SHA-256。属于"由 migration number 推导"，通过。
- `Main` 没有命令行入口调用 `waitForCompletion`，但 controller 提供了这个方法。
- 无失败项。

rubric_passed/rubric_total: 9/9
