# C12 评分笔记（run 4f213e56，TypeScript）

- 总体质量较高：每个 gym 一个 `GymFlow`（Flow ID `gym-<gymId>`），会员目录用 FNV-1a % 4096 的哈希分区 `AttributeMap`，写入 RPC 只 lock+load 目标 bucket，lock 冲突有限次重试后返回 try-again；canonicalization 在 `layout.ts` 里一处定义，两边共用。compile 和 visualize 均通过。
- check-in 日志没有用"RPC 锁 current 追加"，而是 RPC 发 Channel、单个 `AppendCheckIns` Step 批量写入顺序分块（current + 不可变归档块）。这是 skill `patterns.md` 明确推荐的高频追加写法，保证等价，按通过计。
- 最严重的 Dex 规则问题：`controller.ts:117` 和 `:130` 为一次分页响应发了两次先后的 Client 读取（先读 `check-in-meta`，再读 chunk 实例），违反 `rpc.md` Read models 的 "Never issue sequential Client reads to build one response"。由于页边界是固定 sequence，分页结果仍稳定，没有因此判失败；改成 page token 指向单个 chunk、用一个只读 RPC 或一次 Client 读，就能避免。
- 保留策略：只保留最新 50,000 块（500 万条），更早的归档块直接删除，没有先导出到 Flow 外（`gym-flow.ts:79-83`）。题目只说"每次 check-in 都加入日志"，没要求永久保存，skill 也要求设上限，所以不扣分；但这是 agent 自己加的业务规则，应当向业务确认。
- 关闭时 `closeSignal` 优先，Channel 里未写入的 check-in 会被丢弃；`closeGym` 设置 `gym-closing` 不加锁，与同时进行的写 RPC 有窄竞争（快照读到 false 仍提交）。影响小，rubric 未覆盖。
- 字段名 `beltCertified` 应为 belay certified（`gym-flow.ts:17`），是业务术语的笔误。
- 每个 Step 执行都 `goTo` 自己：check-in 稀疏到达时，一个 gym run 会累积数百万次 Step 执行，history 体量 rubric 未考虑。
- rubric 漏掉的：Client 读取方式（顺序读）与 Read models 规则；未经业务确认的数据删除；IdReusePolicy.DISALLOW 使离开后的 gym 无法重新加入（rubric 列为不计分）。
- 9/9
