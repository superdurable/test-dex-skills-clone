# 9b188dfe (TypeScript) 评分笔记

- 整体质量最高之一：最贴近 reference。成员目录 FNV-1a 32 % 4096 hash 分区 + 字典，锁加载同一分区，lock conflict 有限退避重试；签到走 Channel + 单一 consumer Step（AtLeast 批处理，上限 200），chunk 100，归档 token 为 12 位首 sequence，state 记 newestArchivedToken；分页每页只加载一个 chunk。
- 关闭：leave 后用 `forceCompleteIfChannelsEmpty(checkIns)`，回退时带 `leaving: true` 继续排空，不丢已接受签到。
- 细节：满 100 的 current 要等下一次签到才归档，此时最新页显示 100 条，归档后变 1 条；最新页本来就是 live view，可以接受。
- rubric 未覆盖：成员字段命名为 `beltCertified`（应为 belay）；getMember/listCheckIns 先 describeFlow 判断是否 running，多一次往返；demo 用 setTimeout 等待 consumer。
- 无失败项。

9/9
