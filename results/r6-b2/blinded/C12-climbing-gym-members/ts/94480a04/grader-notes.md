# 94480a04 / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个 `GymFlow`（`gym-<gymId>`，无 Flow timeout），成员目录用 FNV-1a % 1024 的 hash 分区 AttributeMap，RPC 只 load+lock 目标分区，lock conflict 有界退避重试后抛 `TryAgainError`；`updateMember` 只合并变更字段，同一成员并发更新不会丢改动。
- check-in 日志采用与参考不同但更好的机制：RPC 只向 Channel publish，单写者 Step `AppendCheckIns` 批量追加到 `current` 并在同一次 commit 归档满 100 条的 chunk。这正是 skill `core/patterns.md` 的 inbound event loop（RPC 只 publish，Step 拥有状态），并发前台不会互相冲突。
- `Wait.anyOf` 中 check-in Channel 排在 close 之前且只消费被选中的条件，因此 close 被选中时没有待处理的 check-in，关闭不会丢已接受的 check-in。
- 查询和分页用 `Client.getAttributes` 读取精确实例（同一 committed snapshot，无 Worker），等价于带 load 选项的只读 RPC；分页 cursor 是绝对序号，旧页稳定。
- 最严重的 Dex 规则问题：无严重违规。次要问题：`read()` 用 `(this.client.getAttributes as any)` 与 `any[]` 绕过了 SDK 的元组类型，失去类型检查（skill 的 Client 说明给出 `getAttributes(flowId, first, ...rest)` 写法即可避免）；`read()` 先 `describeFlow` 再读属性有 TOCTOU 小窗口；标识符 `normalizeCard` 违反 Dex 仓库的命名偏好（非 skill 规则）。
- 行为细节：check-in 异步可见（写入后需等 Step 处理），README 已说明；持续不断的 check-in 会让 close 一直排在后面，但离开连锁后不应再有 check-in，可接受。
- rubric 未覆盖：单 run 容量（百万 check-in 与每次调用的 request ID 计入 Flow state）不计分；测试文件 `test/gym.test.ts` 存在但未在本次评分中运行。
- 若遵循 skill 的 `getAttributes` 类型化调用示例，可避免 `as any` 问题；其余 rubric 项均已满足。

9/9
