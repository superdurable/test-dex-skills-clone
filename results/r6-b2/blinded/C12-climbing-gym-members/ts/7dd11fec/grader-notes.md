# C12 7dd11fec 评分说明

- 总体质量较高：每个 gym 一个 `GymFlow`（ID `gym-<gym>`，无 timeout），目录用 FNV-1a 32 % 1000 的 hash 分区 AttributeMap，controller 对目标分区同时 load + lock；更新另带 `expectedRevision` 乐观校验，两次并发更新都不会静默丢失。
- check-in 日志改用 Channel + 单个循环 Step（`RecordCheckIns`）写 `checkin_state` 和 `current`/`chunk-N`，满 100 条在同一次 execute 内归档；与参考的 RPC 直接追加不同，但单写者、原子提交，保证等价，按 rubric 第 2 条规则判通过。
- 分页用绝对序号 token（`high:oldest`），最多加载 chunk(high)、chunk(low)、current 三个实例，重复读同一 token 结果不变，最新页也是快照。
- 失败项 5：分区数是 `gym-flow.ts:28` 的内联字面量 `1000`，没有命名常量，代码里也没说明改动会让 key 迁移，仅 README 提到。skills `patterns.md` 的 hash-partitioned AttributeMap 一节要求分区数固定并写明，照做可避免。
- 最严重的 Dex 规则问题（rubric 未覆盖）：close 和 check-in 共用一个 Channel，close 已入队但 Step 还没处理时，后续 `submitCheckIn` 仍返回成功，check-in 却在 `gracefulComplete` 后永远不会写入日志（已确认但被丢弃）；README 只要求调用方"close 前停止提交"。在 RPC 里用 Attribute 标记 closing 并拒绝新 check-in 可以修复。
- rubric 未覆盖（负面）：自行加了保留策略，超过 1,000,000 个 chunk 时删除最旧 chunk（`gym-flow.ts:50`），需求没有要求；实际几乎不会触发，影响小。
- rubric 未覆盖（负面）：每条 check-in 一次 Step 执行，几百万条会让单个 run 的 history 很长；容量项不计分。
- rubric 未覆盖（正面）：card 格式校验、ISO UTC 时间校验、openGym 带 requestId + `ignoreAlreadyStarted`，check-in 时间由前台传入，Flow 内不读时钟。
- controller 不重试锁冲突，直接把错误抛给调用方（前台重试），符合"可让一方重试"。
- 客观检查：compile pass，visualize pass（无诊断）。

rubric_passed/rubric_total = 8/9
