# 109706a8 grader notes (Java)

- 整体质量中上：一个轮询 Step 一直轮询到终态。每次变化通过 Flow 自己的 RPC `recordCheckObservation`（持锁）立即提交 `check-status`，然后写 Stream；checkpoint 用 `getLastHeartbeatValue` 恢复；3 天 watchdog 与记录结果的 RPC 共用 `status` 锁；14 天 Flow timeout 也正确。
- 最主要的问题：外部查询 `FixedServices.lookup` 没有自己的调用超时，`submit` 同样没有。卡住的调用只能靠 1 分钟的 heartbeat timeout 发现。
- rubric 没覆盖的问题：用 `setClient` 在构造后注入 Client（post-construction wiring）；在 Execute 中用 Client 调用本 Flow 的 RPC 来做中途提交，这样可行，但 skills 没有给出这条路径。overdue 之后轮询仍会继续，之后的批准会把状态覆盖为 `awaiting pickup`，这是可以接受的业务解读。代码很紧凑，可读性一般；`status` 这个 Attribute 名偏泛。
- 失败原因分类：
  - item 2 `agent-slip`：`dex-sdk/references/java/primitives.md`（Polling an external job 一节，"it calls the provider with its own timeout"）和 `core/patterns.md:302`（"Never: Call an external system without its own timeout"）都写得很清楚，agent 没有遵守。

rubric_passed/rubric_total: 10/11
