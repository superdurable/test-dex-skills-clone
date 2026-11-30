# 01cfbd78 / C11-hotel-room-registry 评分笔记

- 整体质量较高：每个房间一个长期 `RoomFlow`，Flow ID 用 hotel code 长度前缀（`room-<len>-<hotel>-<room>`）保证无歧义；PMS 调用放在不持锁的 `ObtainRegistrationNumber`，再由持 revision 锁的短 Step `RecordRegistration` 保存号码，控制器用 `waitForAttributeMatch(registrationNumber notEqualTo "")` 等待（缺失的 Attribute 不匹配，语义正确）。
- 钥匙卡 Step 心跳与方法超时均为 10 分钟（> 8 分钟），重试总时长 24h 有界，传入 `cancellationSignal` 并加 9 分钟客户端超时；`RecordKeyCards` 持锁写结果、递增 revision，`deadEnd()` 保持 Flow 开放。
- 启动身份正确：Request ID = 全部六个字段的 sha256，`ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW`，`FlowAlreadyStartedError` 转为拒绝。
- 最严重的 Dex 规则问题：`dex/attribute-store.yaml` 的 `rowKey: "{hotel_code}/{room_number}"` 与实际 Flow ID 格式 `room-<len>-<hotel>-<room>` 不匹配（Flow ID 中没有 `/`，且 README 自称 `/` 是保留字符），按 Server Attribute Store reference，不匹配的 Flow ID 会跳过整个 batch，`room_states` 永远不会有行。分析师的 SQL 需求实际不可用，第 2 项因此失败。
- 次要问题：`room-flow.ts:144` 注释仍写 `Flow ID = room:<hotel>:<room>`，与实现不符；`changeRoom` RPC 在状态转为 clean_vacant 时读取 wall clock 作为 lastCleanedAt（skills 允许 RPC 用自身时钟，但调用方提供时间更可审计）；未校验 hotel/room 中的保留字符，依赖 Server 拒绝。
- `revision` 用 `doubleCodec` 而非整数 codec，比较可用但不如 int64 精确；projection 中把 revision 也同步了（不计分）。
- 客观检查：compile pass；job.json 中 visualize 记为 `error`（`visualizeFiles` 为空），按 fail 记录，未重跑。
- services log 显示 PMS 与 key-card 各只 applied 一次，引用稳定，无重复副作用。
- rubric 遗漏：第 2 项只检查"选中了 store 并有映射 room_states 的配置"，没有明确要求 `rowKey` 模板与 Flow ID 格式一致；本评分按 Dex reviewer 的读法判定为失败。
- 可避免失败的 skill 指引：`references/core/attribute.md` "Attribute Store sync" 中"A row key template makes the Flow ID format a storage contract. Settle both before the first write"，以及 `flow-shapes-and-state.md` 中"The Flow ID is the entity ID. It becomes the table's primary key, or its key columns with a row key template"；按此应写成 `rowKey: "room-{*}-{hotel_code}-{room_number}"` 之类与 Flow ID 一致的模板（注意 `{*}` 后的 `-` 分隔与 hotel code 中的 `-` 冲突，最好像 reference 那样限制为字母数字），并用真实表测试 key 列映射。

9/10
