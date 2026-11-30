# b2040917 grader notes

- 整体质量：高。出价 RPC 只校验并 publish；等待 Step 用 `AnyOf` 加 30 天 Timer 循环；保留窗口逐条删除；读取只取一页所需的实例；visualize 无诊断。
- 最严重的 Dex 规则违反：`EndLot` 也消费 `pending-bids` 并写历史（`:274-275`），bid Channel 有两个消费者，违反 `core/patterns.md:377`（item 3）。
- item 5 判通过：关拍 Channel 声明在前（作者有意防止出价饿死关拍），但 `EndLot` 先 drain 再 `forceCompleteIfChannelsEmpty`，这正是 skill `patterns.md:373`"顺序必须不同就先 drain"允许的写法。
- rubric 没覆盖的：每条出价一个 AttributeMap 实例（chunk size 1），2,000 个小实例的单实例开销偏大，`core/attribute.md:25` 建议小记录分块；`EndLot` 在 drain 过程中就把 `lot-state` 置为 ended，短时间内状态显示"已结束"但仍在记录出价；分页先读 `last-bid-sequence` 再读实例，是两次快照，不是一次。
- 可避免失败的 skill 指引：
  - item 3：`core/patterns.md:377`（drain 的 fallback 回到等待 Step 并带上结束原因，由它记录剩余出价）。
  - 存储粒度：`core/attribute.md:25` 与 Sequentially chunked AttributeMap 模式。

15/16
