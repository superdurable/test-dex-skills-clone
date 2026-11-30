# C15-catalog-migration / 9e0e5191 评分说明

- 整体质量高：`StartMigration` 用 `goToMany` 同时起 reader（`ReadPages`，每次 Execute 读一页，cursor 放在 Step input）和 writer（`AwaitPage` -> `WriteRecords`，`forOne` 单一消费者，每次写 100 条），按导出顺序写入，`record_number` 作为引用，日志里 3600 次 applied，无重复 applied。
- 超时和重试设置正确：export Step 的 method/heartbeat timeout 都是 10 分钟，大于一分钟；retry `totalDuration` 24h 有上限；HTTP client 有 3 分钟 request timeout，Java 阻塞调用的时间也有上限。
- 结束标记用最后一页的 `last=true`（rubric 认可的 end flag 替代方案）；reader `deadEnd`，由 writer 在写完最后一页后 `forceComplete`，输出带 `recordsRead` 和 `recordsWritten`。
- 唯一扣分项（第 8 项）：controller 只 start 和读 Attribute/状态，没有用 `waitForFlow` 等待完成输出，也没有读取 `MigrationReport`。遵循 skill `references/java/java.md` 中 `waitForFlow(flowId, timeout)` 的 controller 写法就能避免。
- 最严重的 Dex 规则问题：没有明确违反规则的地方。第 8 项是 controller 功能缺失，不算规则违反。
- rubric 没覆盖的优点：按 SKILL.md 中「Pending messages in one Channel = 1000」的限制做了 back pressure（积压达到 300 页时 reader 暂停），避免 Channel 溢出；`InterruptedException` 按 Java skill 的写法恢复 interrupt 标志后返回 `deadEnd`；永久 4xx 写入 `failure` Attribute 后 `forceFail`。
- rubric 没覆盖的不足：back pressure 用 2 秒 Timer 轮询另一个 branch 写的 `pages-written` Attribute，积压时间长会产生大量 Step 执行和历史记录；用一个 Channel 信号或 Attribute-match 类 Condition 会更省资源。writer 结束前比较 `recordsRead == recordsWritten` 只是附加的校验，不影响正确性。
- Start 输入类型在 `Dtos` 中定义，`dexcli visualize` 给出 2 个 `start_input_unresolved` warning，不影响评分。

8/9
