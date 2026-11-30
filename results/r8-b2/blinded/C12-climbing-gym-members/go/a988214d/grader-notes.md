# a988214d / C12-climbing-gym-members 评分说明

- 总体：代码质量较高。canonical 卡号、每会员一个实例的 lock/load、按字段合并的 update、lock conflict 重试后返回 ErrTryAgain、绝对 seq cursor 翻页都做对了，compile 和 visualize 都通过。但整体架构以 64 MiB 容量为理由，把每个 gym 拆成 1 + 128 + N 个 Flow，rubric 明确说这个理由不加分也不扣分。
- 最严重的 Dex 规则问题：违反 Flow 边界规则（flow.md "Find the Flow boundary"，SKILL.md:123）。成员 shard、日志 segment 和 gym 的 owner、生命周期都相同，本该是同一 Flow 里的 AttributeMap。sequencer 每个 batch 都要跨 Flow 调 StartFlow 加 AppendEntries，属于高频跨 Flow 调用。
- 由此带来的后果：关闭不是一个整体，closeGym 逐个 StopFlow（gymflow.go:205-229）；子 Flow 没有 Flow timeout，GymFlow 被 Client StopFlow 或失败时会孤立存活（patterns.md:686/888），违反"member records never exist outside a gym"；invokeMember 不检查 gym 状态，closing 期间 shard 仍接受注册和更新。
- rubric 没覆盖的问题：RegisterMember、UpdateMember、AppendEntries 没有声明 WritesRequireAttributeLock，visualize 也报了 2 个 lock_requirement_not_declared。互斥完全依赖调用方加锁，不带锁的调用方会造成 read-modify-write 竞争。
- rubric 没覆盖的问题：GymFlow 每处理一个最多 100 条的 batch 就 GoTo 自己一次，几百万次签到会让 history 不断增长；openGym 只启动了一部分 shard 就失败时，已启动的 shard 会留下孤儿。
- rubric 没覆盖的优点：check-in 通过 Channel 接收，多个前台不争锁；可选 request ID 让重试只计一次；Flow 内部不读时钟，缺省时间用 FlowStartedAt。
- 怎样避免第 1 项失败：按 flow.md 的 Flow-boundary 决策表（同一 owner、同一生命周期就不拆），加上 SKILL.md:253-254 的 hash-partitioned 和 sequentially chunked 模式，把成员和日志放在一个 gym Flow 里，用 RPC 写入，用 Client StopFlow 统一关闭。
8/9
