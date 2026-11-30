# C11 run 34880289 评分笔记

- 整体质量：高。每个房间一个 `RoomFlow`，Flow ID 用 hex 编码 hotel/room，不会撞 ID；首个 Step `RegisterRoom` 在 Execute 里用 `${flowId}:registration` 调物业系统，与 `revision=1` 同一 commit 写入 room，controller 用 `waitForAttributeMatch(revision > 0)` 提前返回；`SetupKeyCards` 设了 10 分钟 method/heartbeat timeout 和明确重试预算，结果由带锁的 `RecordKeyCards` 写入并递增 revision。
- 准入：Request ID 为全部六个字段的 sha256，`ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW`，`FlowAlreadyStartedError` 转为拒绝，符合 skill 的 start identity 规则。
- 并发：`changeRoom` 锁 `room` 并校验 `expectedRevision`，`RpcLockConflictError` 转为 "try again"；所有写 revision 的地方都在同一把锁下。
- 最严重的 Dex 规则问题：无硬性违规。较弱处：`revision` 用 `doubleCodec` 而非 int64（SDK 支持数值匹配、+1 精确，判为通过）；初始 Attribute `registration` 写入后从未读取（visualize 报 `unused_resource`），README 声称它用于冲突检测，但实际由 Request ID 完成，属于死状态。
- rubric 没覆盖的点（坏）：整个房间投影为单个 jsonb 列 `room`，分析师需写 `room->>'status'`，不如按字段分列（status、rate_class 等）易用，类型约束也弱；RPC 本身不校验 `changes` 字段（校验只在 HTTP 层 `main.ts`），绕过 HTTP 的调用方可写入非法 status。
- rubric 没覆盖的点（坏）：key-card 重试耗尽后没有失败路由，Step 失败可能让 Flow 失败、房间不再接受修改（rubric 明确不要求）。
- rubric 没覆盖的点（好）：README 说明了投影丢写需对账、408 后重复 wait、注册超时为未知结果应重发同一请求。
- 若遵循 skill `core/patterns.md` 修订水位模式（`revision: integer Attribute`，TS 用 `int64Codec`）和 `core/attribute.md`「Attribute Store sync」中按 Attribute 映射列的做法，可避免上述较弱设计；删除未使用的 `registration` Attribute 可消除 visualize 警告。
- 10/10
