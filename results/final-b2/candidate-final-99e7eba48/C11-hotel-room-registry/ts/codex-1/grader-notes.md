# ff6df101 (TypeScript) 评分说明

- 整体正确：hex 编码 Flow ID 无歧义；初始 Attribute 随 start 原子提交，start 返回即已保存；发卡调用不持锁，结果在短的加锁 Step 中写入并推进 revision，`deadEnd` 保持 Flow 打开。
- 注册去重：完整详情 Request ID + ignoreAlreadyStarted + DISALLOW，AlreadyStarted 分支读原始 registration 比较后拒绝，符合 start identity 规则。
- 投影形状：所有房间字段放在一个 JSON Attribute `roomState`，投影到 `jsonb` 列；SQL 可用 `->>` 查询，满足需求，但不如逐字段列方便分析，也让每次修改都重写整份 JSON。按"不同机制、同等保证"判通过。
- 无 Dex 规则违规。小问题（不计分）：发卡重试耗尽后无失败路由，Flow 失败关闭后房间不可再改；额外的 `resyncRoom` RPC 用于丢失投影后的重写，合理；README 承认工作区 Node 26 超出 SDK 支持范围。
- objective：visualize 警告 `start_input_unresolved`（start 输入为 void）与 `unused_resource`（registration），不影响评分。
- rubric 遗漏：未区分逐字段投影与 JSON 整体投影；未要求发卡失败后房间仍可修改。
- 无失败项。

10/10
