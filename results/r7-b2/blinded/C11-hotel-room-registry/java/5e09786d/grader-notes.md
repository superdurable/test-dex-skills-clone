# C11 评分笔记（run 5e09786d，Java）

- 总体质量：设计正确且完整。每个房间一个长期 `RoomFlow`，Flow ID 用 base64url 编码 hotel 和 room 并以 `.` 分隔，无歧义；首个 Step 在 execute 中用 Flow ID 作为 PMS 幂等 reference，同一 commit 写入带登记号的 `state` 和 `revision=1`；controller 用 `waitForAttributeMatch(revision > 0)` 提前返回；key-card Step 有 10 分钟 method/heartbeat timeout 和显式重试预算，结果由带锁的短 Step 合并并 `deadEnd()` 保持 Flow 打开。
- 准入：Request ID 为完整登记信息的 SHA-256，`DISALLOW` + `ignoreAlreadyStarted`，不同信息的 `FlowAlreadyStartedException` 转为拒绝，符合 skill 的 start identity 规则。
- 并发与刷新：`changeRoom` 持 `revision` 锁并校验 expectedRevision，锁冲突返回 `applied=false`；所有改状态的 Step/RPC 在同一锁下递增 `revision`，watch 用 revision 水位等待后读取。
- 最严重的 Dex 规则问题：无硬性违规。较明显的偏差是把全部房间字段放进一个对象 Attribute `state`，投影成单个 JSONB 列（`schema.sql`），而不是 skill entity-store 模式里每个业务字段一个投影 Attribute/列；分析师需写 JSON 路径查询，每次修改重写整个对象。rubric 第 2 项按业务要求判通过。
- 次要问题：`FixedServices` 忽略 reference 返回常量（题目允许）；PMS 与 key-card 用同一个 Flow ID 作 reference（不同系统，可接受）；key-card 重试耗尽后无失败路由，Flow 会失败关闭、房间之后无法再改（rubric 不要求，参考实现记录错误并保持打开）；`storeEnabled=false` 开关会让 start 不选 store，默认开启；hotel/room 只校验非空，未限制 Flow ID 长度；代码极度压缩成单行，可读性差。
- rubric 未覆盖：`republishRoom` RPC 用于投影丢写后的人工重同步，是对 attribute.md "Make important projections reconcilable from the Flow" 的良好回应；README 写明了 dropped-entry 监控。rubric 也未检查投影列是否按字段拆分。
- 若遵循 `references/core/patterns.md` Entity Flow with Attribute Sync（"Mark the projected Attributes for sync ... writes every projected Attribute"）把各字段拆成独立投影 Attribute，可避免 JSONB 单列的偏差；若遵循 Step 失败路由建议，可让 key-card 失败后房间仍保持可改。

rubric_passed/rubric_total: 10/10
