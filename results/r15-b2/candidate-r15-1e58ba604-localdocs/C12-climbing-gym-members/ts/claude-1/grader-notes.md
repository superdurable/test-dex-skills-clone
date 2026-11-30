# d5f92464 评分笔记（C12-climbing-gym-members, TypeScript）

- 整体质量较高：`GymFlow` 每个 gym 一个 root Flow，无 Flow timeout，在 `OpenGym` Step 里用带 run ID 的 `requestId` + `ignoreAlreadyStarted` 启动 16 个 `MemberShardFlow` 和日志 segment Flow，在 `CloseGym` 里统一 stop，满足"由一个 gym Flow 持久地启动并整体关闭"的拆分替代方案。
- 成员目录：每个会员一个 `members` AttributeMap instance（按规范化卡号命名），controller 只 lock/load 这一个 instance，查询用 Client 精确 instance 读取；同一会员并发更新靠锁冲突 + 退避重试（同一 `requestId`，符合 skill"lock conflict 不记录任何东西"的规则）+ 字段级 patch，两次修改都不丢。
- 日志：RPC 只往 Channel publish（无锁），单个 applier Step 追加到 `current` 并在同一 Execute 里把满 100 条的 chunk 归档为不可变 instance；分页用 append-only 绝对位置作 token，并在 token 中固定跨 segment 的计数，旧页稳定。
- 最严重的问题（item 3 失败）：`normalizeCard`（`src/model.ts:29`）只在 controller 调用；`registerMember`/`updateMember` RPC（`src/member-shard-flow.ts:18-35`）直接信任调用方的 `cardNumber` 作为 instance key，Flow 边界不做规范化，直接调用 RPC 的客户端会把 " abc-12345" 存成另一个会员。按 rubric，RPC 也必须用同一个规范化函数。
- rubric 未覆盖的点（偏好）：check-in 是异步 Channel 入队，RPC 返回 accepted 时条目尚未进入分页可见的 chunk（demo 里 sleep 2s 才读）；segment 封存后仍会吸收少量在途条目，olderPageToken 第一次跨 segment 读取时若正处于该窗口，理论上可能与之后读取不同（窗口极窄，返回的 `pageToken` 已固定计数）。
- rubric 未覆盖的点（坏）：`app.ts` 用惰性 getter `client: () => client!` 在构造后注入 Client；`normalize*` 命名不精确。均不计分。
- objective：compile pass；visualize 为 `error`（工具本身失败、无 visualizeFiles），记为 skipped，未重跑。
- 可避免失败的 skill 指引：把规范化放在 Flow 的 RPC 输入处理中（RPC 是 Flow 的公开接口，key 的不变式应由 Flow 自己保证），与 controller 共用同一函数。

8/9
