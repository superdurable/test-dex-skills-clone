# C12 cd1b3be9 评分笔记

- 总体：TypeScript 实现，编译和 `dexcli visualize` 都通过（仅 1 个 start_input_unresolved warning）。hash 分区、card 规范化、bucket 实例锁加冲突重试、100 条 chunk 的日志与基于全局 seq 的稳定分页都做得正确，controller 覆盖了所有用户操作。
- 最严重的 Dex 规则问题：Flow 边界拆错。为规避 64 MiB 单 run 上限，把会员目录拆成每个 gym 64 个 `MemberShardFlow`，把日志拆成多个 `LogSegmentFlow`（`src/layout.ts:51-52`）。会员和签到记录因此不在 gym 的 run 里，"Member records never exist outside a gym" 不成立。关闭也不是一个整体：`CloseGym` 在 Step 里用 Client 逐个 terminate 64+N 个 run（`src/gym-flow.ts:101-110`）。rubric 第 1 项判 fail。
- 其他风险（rubric 未覆盖）：每次会员操作和签到都先跨 Flow 读 gym 状态（`requireOpen`，`src/controller.ts:86`），再写 shard 或 segment Flow，属于 check-then-act。close 进行中仍可能写进还没被 terminate 的 shard。segment 满时还要经 GymFlow 的 Channel 和 Step 启动新 Flow 来切换，增加了跨 Flow 协调。
- 其他风险：`ClientHolder` 在构造后才 `set` Client（`src/client-holder.ts:6`, `src/app.ts:24`），是构造后注入的写法。依赖本身已由构造函数注入，能用，但属于启动顺序上的权宜做法。
- rubric 漏掉的优点：分页 token 锚定在不可变的全局 seq 上，跨 chunk、跨 segment 的页也稳定；chunk 追加用 `expectedChunk` 加 stale 重试，在加锁前选对了 chunk 实例，设计细致。
- rubric 漏掉的缺点：签到是多台前台并发直接锁写当前 chunk，skill 建议高频并发追加时经 Channel 交给单个写入 Step。capacity 问题按 rubric 不计分。
- 可避免失败的 skill 指引：`references/core/flow.md` 的 "Find the Flow boundary"。shard 和 segment 与 gym 生命周期、所有者都相同（问题 1-3 不全为 yes），而且每次操作都要跨 Flow 交互（问题 4 为 yes），按规则应留在同一个 Flow 的 AttributeMap 里（"Otherwise: Use Steps, Attributes, or AttributeMaps in the existing Flow"）。容量问题应调大 limit，或按 sequentially chunked 模式在同一个 Flow 内归档、裁剪旧 chunk，不应拆成多个 Flow。

rubric_passed/rubric_total = 8/9
