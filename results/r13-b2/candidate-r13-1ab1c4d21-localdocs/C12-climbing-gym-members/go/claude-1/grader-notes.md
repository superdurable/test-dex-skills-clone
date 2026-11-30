# 43658741 / C12-climbing-gym-members 评分备注

- 整体质量：设计正确、简洁。每个 gym 一个长期 `GymFlow`（Flow ID `gym-<id>`，无 Steps，无 timeout），`LeaveGym` 用 `StopFlow` 一次关闭；compile 通过，带真实 server 的集成测试 `gym/gym_test.go` 覆盖了并发更新同一会员、并发注册不同会员、250 条 check-in 分页与重读稳定。
- 会员目录选了 rubric 认可的等价方案：每个规范化卡号一个 `members` AttributeMap instance，controller 按精确名字 load，写操作再 lock 该 instance；`UpdateMember` 是字段级 patch，锁冲突由 `withRetry` 重试，不丢改动。
- 签到日志：`next-checkin-seq` 计数并作为写锁，`current` 满 100 条归档为不可变 `chunk-NNN`；分页用绝对序号游标 `before`，页可能跨两个 chunk，但都是不可变数据，重读稳定。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（3 个 error）——Go Flow 缺少 FDG 2.0 必需的 `GetDexSummary`/`GetDexDisplay`；`GetCheckInPage` 的 map load 通过辅助函数 `ChunkLoads` 在调用时传入，analyzer 无法识别（`attribute_map_read_not_loaded`），应在 RPC 上加 `// dex:invocation-load attribute-map:checkin-chunks` 声明。运行时行为本身没有错。
- 次要：`members` 写入的锁只由 controller 在调用时传入，定义上没有 `dex.WritesRequireLock()`（analyzer warning），绕过 controller 的调用方可能无锁写入；`LeaveGym` 用 `CancelFlow`，run 以 canceled 结束而不是 completed；`RecordCheckIn` 未设 `IsTransactional`，网络超时后的重试（非锁冲突）可能重复记一条 check-in。
- rubric 未覆盖：visualize 的 error 诊断与 view RPC 要求；写锁要求未在定义上声明；check-in 的幂等性。
- 可避免失败的 skill 指引：`dex-app-builder/references/fdg-authoring.md` 的 "Summary and Display"（Go 两个 view RPC 都必须定义）以及 SKILL.md "fix every `dexcli visualize` error diagnostic before handoff"；按 analyzer 提示声明 invocation-load 与 lock requirement 即可清零。

rubric: 9/9
