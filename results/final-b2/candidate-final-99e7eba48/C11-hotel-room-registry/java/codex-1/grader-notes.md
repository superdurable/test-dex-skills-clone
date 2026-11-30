# 09ee4b00 (Java) 评分说明

- 整体质量高：长度前缀 + SHA-256 的 Flow ID 无歧义；初始 Attribute 随 start 原子提交，start 返回即已保存；发卡调用不持锁，结果在短的加锁 Step 中写入并推进 revision，符合 `attribute.md:48`。
- 注册去重：完整详情的 Request ID + ignoreAlreadyStarted + DISALLOW；AlreadyStarted 分支用 Client Attribute 读取原始登记并比较，符合 `error-handling.md` 的 start identity 规则。
- 并发：`state` 锁 + expectedRevision；lock conflict 返回 `applied=false, state=null`，与 stale revision 无法区分，但不算吞掉冲突（README 说明需重试）。
- 无 Dex 规则违规。小问题（不计分）：发卡重试耗尽后无失败路由，Flow 会失败关闭，房间之后无法再修改；`changeRoom` 要求整份可编辑字段替换，不读写时钟，合理。
- rubric 遗漏：未要求发卡失败后房间仍可修改（参考实现有 `RecordKeyCardFailure`）；`registration`/`state` 冗余存储与投影列重复，不影响正确性。
- 无失败项。

10/10
