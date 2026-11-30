# 753f7261 (Go) 评分说明

- 整体：流程分支、3 天 Timer（72h 原值）、director 无 Timer、付款 reference 和长重试都正确；代码紧凑但可读性一般（单文件、无注释）。
- 最严重的问题（item 5）：`SubmitDecision` 不加锁、只检查状态后 publish，不原子地记录"已决定"；两个同时决策的人 RPC 都返回 true。controller 事后用 `WaitForAttributeMatch` + Decision.ID 推断谁赢，30 秒超时就只能报 "outcome unknown"，其他调用方（不经此 controller）完全得不到拒绝。
- 同类竞态：Timer 赢时已排队的 manager 决策留在 Channel 里不被消费，状态里看不出它"没算数"，只能靠 controller 推断。
- 遵循 skill 可避免：core/rpc.md "Only a shared Attribute lock excludes a Step or RPC that declares it" 以及审批模式里 RPC 锁状态 Attribute、检查等待值、写决定状态再 publish 的做法。
- rubric 未覆盖：`GetDexDisplay`/`GetDexSummary` 返回空 map；awaitManager/awaitDirector 对 `ds[0]` 不检查长度；`recordClaim` 对无效 claim 直接 `ForceFail`。
- controller 用 `uuid` 生成 decision ID 和 blob cache 目录，在 controller 侧，不影响确定性。

rubric_passed/rubric_total: 15/16
