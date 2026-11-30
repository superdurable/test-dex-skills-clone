# e813f411 (Python) 评分说明

- 整体质量好，代码很短：RPC 只校验并 publish；`AwaitAuction` 是唯一的 consumer 和 writer；关闭时用 `force_complete_if_channels_empty` 排空。各项都能对上。
- 存储布局：每条 bid 一个 AttributeMap 实例（按 sequence 编号），追加时只写 1 个 key、删 1 个 key，严格保留 2,000 条。按 rule 2 视为等价的分区布局，第 7、8 项通过；保留起点由 `SEQUENCE` 推算，没有单独存字段。代价是读一页要读 50 个实例，但仍是一次 `get_attributes`。
- 第 11 项（宽松通过）：`start` 用了 `DISALLOW`，但没有开 `ignore_already_started`，也没有捕获错误。对同一 lot 再次 start 会抛出 `FlowAlreadyStartedError`，作为领域冲突交给调用方（`core/error-handling.md:83` 认可这种做法），不会开出第二场拍卖。缺点：README 要求不确定时用同一 request ID 重试，但没开 `ignore_already_started`，同 ID 重试也会报错，没法接回已有的 run。
- 状态通过 `wait_for_flow` 读取完成输出；结束说明只在输出里，没有存成 Attribute。可以接受。
- 没有 Dex 规则违规。没有失败项。

16/16
