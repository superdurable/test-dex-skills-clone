# 85e14e25 / C3-auction-bids 评分笔记

- 总体：单 Channel `commands`（bid 与 end 共用、无锁 RPC 只校验后 publish）加唯一等待 Step `CollectBids` 的事件循环，顺序、不丢 bid、30 天 Timer 每轮重建、按 50 条分块和保留 2,000 条都做对了；controller 的 start、RPC、Client 读取也都正确。
- 最严重的 Dex 规则问题：seller 结束或 unsold 之后 run 永远不结束，`CollectBids` 改为 `Wait.until(commands.atLeast(1))` 一直挂着（`src/auction-lot-flow.ts:77`、`:122`），违背 skill「每个关闭 Step 用 ForceCompleteIfChannelsEmpty 完成」，第 4 项不过；结束的 lot 会成为永久空闲的 run。
- 第 7 项不过：`executeLoadAttributeMaps: [bidChunks]` 每次执行都加载整个 map（约 41 块、2,050 条 bid），再用 `getAllInstanceKeys` 枚举后删除（`:72`、`:119`）；skill「Select the whole map only to enumerate it」，而要删的块号可由 `bid-count` 算出，本应用 `executeLoadAttributeMapInstances` 只加载当前块。
- 第 2 项备注：Channel 满（RESOURCE_EXHAUSTED）和 UNAVAILABLE 的重试只做 8 次后抛出（`src/controller.ts:87`），rubric 对 Channel 设计允许，但极端突发下有效 bid 仍可能被拒。
- 第 6 项备注：用「batch 为空」判断 Timer 胜出而不是显式 Timer 结果；因为另一个 Condition 至少消费一条消息，这样判断成立，但 skill 推荐显式 Timer 结果。
- 第 5 项备注（不计分）：unsold 关闭只做 `commands.size` 预检而非原子的 complete-if-empty；若在 Step 提交后又有已确认的 bid 到达，bid 会被记录但状态仍是 `unsold`。
- rubric 未覆盖：RPC 在 status 非 open 时拒绝（与 Step 更新状态之间存在竞争，已确认的晚到 bid 会记在 end 之后，README 有说明）；`endAuction` 用固定 requestId `end-<lotId>`；Execute 里用 `Date.now()` 写 `ended-at`（Execute 结果只提交一次，可接受）。
- objective：job.json 的 visualize 为 error（harness 工具失败，未分析任何文件）。我在 scratch 副本上用 dexcli v1.48.1、`@superdurable/dex` 1.45.17、typescript 5.9.3 重跑，结果 valid=false：`dynamic_resource_access`（`:97`，在嵌套函数 `chunkFor` 里访问 `bidChunks`）、`v2_step_explanation` 和 `v2_step_group`（`:66`，缺 FDG 2.0 directive），因此记为 fail。
- 能避免失败的 skill 指导：polling-and-timers.md「Idle Timer with Resolution」的关闭 Step 规则（ForceCompleteIfChannelsEmpty 后完成）；core/step.md 与 attribute.md「已知 key 选择精确实例，只有枚举才加载整个 map」；FDG 2.0 Step 的 `dex:explanation`/`dex:group` 要求。

rubric_passed/rubric_total: 14/16
