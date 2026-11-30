# 87418798 评分说明

- 总体：写路径设计好：无锁发布、单一等待 Step、出价 Condition 在前、`forceCompleteIfChannelsEmpty` 排空。可变尾部放在小的 `bid-ledger` Attribute 里，满 50 条才写成只读块，并删除 40 块之前的块，追加不加载 map。
- 唯一失败：读页 RPC 用 `loadAttributeMaps:[bidChunks]`（src/auction-lot-flow.ts:245），每次读页加载全部保留块，而不是只加载需要的块实例。
- 客观检查：`dexcli visualize` 失败，`dynamic_resource_access` 指向 line 263：在嵌套函数 `find` 里调用 `bidChunks.get`。rubric 没有对应条目。
- 次要问题（rubric 未覆盖）：`closeLot` 不加锁读写 `close-requested`，两个并发的关闭请求都可能被接受（第二个 note 会留在 Channel 里未消费）。
- 可避免失败的 skill 指引：patterns.md 的 Sequentially chunked AttributeMap（`getPage` 的调用选项只加载 `chunks[token]`），或直接用 Client `getAttributes` 读取 `bidChunks.instance(key)`。

rubric_passed/rubric_total: 15/16
