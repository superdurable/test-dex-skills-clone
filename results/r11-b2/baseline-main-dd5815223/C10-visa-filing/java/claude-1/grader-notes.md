# 5d38a8e4 / C10-visa-filing 评分笔记

- 总体：质量高。采用 WaitFor Timer 轮询形态，3 天 watchdog 从提交时启动，与 RecordCheckResult 共享 `check-outcome` 锁，结果与 overdue 互斥；14 天用 Flow timeout + HANDLER，handler 无 case number 时跳过 withdraw；controller 用 `waitForAttributeMatch(notEqualTo)` 做实时更新，`getAttributes` 读当前状态。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：无明确违规。较小的点：`PollSecurityCheck` 的 `lookupStatus` 是 Java 阻塞调用，没有客户端超时（rubric 只建议不计分），卡住的调用会占用 Worker slot 直到返回。
- `PollSecurityCheck` 每轮无条件 `status.set(current)`，没有与已提交状态比较；对 Attribute 来说同值写入不会唤醒 notEqualTo watcher，等价于变更检测，判 item 3 通过。若改用 Stream 就会产生重复消息。
- `PollSecurityCheck` 在 Execute 中不持锁写 `application-status`；watchdog 用 `withCancelingSteps` 取消轮询 Step，被取消 Step 的提交会被拒，因此不会覆盖 `check overdue`，但这一点依赖取消语义，未显式加锁。
- 取消正在运行的 `PollSecurityCheck`（只读查询）符合“只有无外部副作用的 Step 才可取消”的规则。
- watchdog 只等 Timer，不等 check-finished Channel，而是由 RecordCheckResult 用 `withCancelingSteps(WatchCheckDeadline)` 取消；与参考中的 AnyOf 等价。
- RPC `choosePickupSlot` 锁 `pickup-requested` 而非状态锁，靠 `status == approved` 判断；与 timeout handler 并发时最坏只是向已关闭 Flow 发布，影响可忽略。
- rubric 未覆盖：visualize 有 2 个 `start_input_unresolved` 警告（start input 记录类型不在 Flow 源文件中），Dex Web 无法据此生成启动表单；把 `ApplicationRequest` 嵌套进 Flow 类即可避免。
- 对应 skill 指引：SKILL.md “Silent calls need a higher heartbeat timeout” 中建议给不能感知取消的 Java 调用设置客户端超时，遵循即可补上第一点。
- 结果：11/11
