# C10-visa-filing / ffae4584 评分笔记

- 总体质量高：提交（稳定 reference、5 次重试、ExecuteFailure 路由）、Polling（单个 Execute 内 lookup/heartbeat/sleep，状态变化时提交并重入）、3 天 watchdog、14 天 Flow timeout + handler、取件 RPC + Channel 都正确；compile 与 `dexcli visualize` 通过（2 个 warning：dataclass 跨文件无法生成表单；ExpiryRecovery 只经 timeout handler 失败路由可达，属预期）。
- 最严重的 Dex 规则偏差：`WatchCheckDeadline`（visa/flow.py:171-187）只等 `Timer(3 days)`，没有和记录结果的 Step 共用 Attribute lock、也不在锁下复查状态，靠 `with_canceling_steps` / `force_complete` 的提交先后来保证一致。记录的状态不会矛盾，但 Timer 与 approved 同时发生时，watchdog 的 Execute 可能已发出一条多余的 "check overdue" 员工通知。skill core/patterns.md Polling 一节的 watchdog 规则（共用锁、锁下读状态再判 overdue）可避免。
- 次要：`check-revision` 自增与 `application-status` 由并行 Step 写入，均未声明锁；当前只有一个顺序写者，不构成竞争，但偏离 Attribute match 模式"推进状态者共用锁并自增 revision"的建议。
- 实时状态没有用 Stream，而是 `check-history` + `check-revision` + `wait_for_attribute_match` 长轮询（controller.py:58-82）。每次变化都立即持久提交，迟到的观察者也能补齐历史，保证不弱于 Stream；按评分规则 2 视为等价机制通过第 6、9 项。
- Checkpoint 没用 `last_heartbeat_value`，改用已提交的 `PollInput.last_check_status`；因为每次变化都结束本次 attempt，二者等价。
- 每小时 `POLL_WINDOW` 重入是分段手段，不是 Timer 循环，也不承担业务期限；`ResumeCheckPolling` 在 lookup 连续失败后重回轮询，由 watchdog 兜底，设计合理。
- Rubric 未覆盖的好处：启动带 request_id / ignore_already_started / DISALLOW；RPC 只在 approved 后接受一次 slot；timeout handler 失败有 ExpiryRecovery 兜底并通知人工撤案。
- Rubric 未覆盖的不足：watchdog tie 时可能多发通知（见上）；`check-history` 整体重写（值很少，可接受）。

rubric_passed/rubric_total: 11/11
