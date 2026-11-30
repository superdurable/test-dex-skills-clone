# e78ed970 (Go) 评分笔记

- 整体质量好：标准 hash partition（FNV-1a % 4096，分区内是 card -> Member 字典），controller 同时 lock + load 同一分区；`ExpectedVersion` 乐观并发叠加分区锁，并发修改不会丢；check-in 走 Channel + 单写者 Step，关闭时先排空 Channel 再完成。
- 分页 token 是快照的最后一个 sequence，无 token 的读也返回可重读的 token；一页最多跨两个 chunk，加载三个 instance。
- 没有严重 Dex 规则违反。缺点：一次 Step 只处理一条 check-in（`ForOne`），百万级 check-in 吞吐偏低，rubric 不计。
- 失败项 5：分区数常量 `partitions = 4096`（flow.go:15）没有代码注释说明它是持久布局、改了会移动 key；只在 README 写了。
- 分类：item 5 `skill-gap`：`dex-sdk/references/core/patterns.md` "Partitioned AttributeMap state"（"The layout is persisted schema"）和 `self-check.md` 第 4 条只说要在首次发布前定下 partition count，没有要求在常量旁注明它是持久布局、不可修改。
- 遵循 hash-partitioned 模式中"在常量旁标注 persisted layout"的提示（若 skills 写明）即可避免。

8/9
