# b1c6e307 (Python) grader notes

- 整体质量高：TranslationJobFlow 同时承担 submission 和 translation（Flow ID = 编号），VendorAccountFlow 用一个 LEDGER Attribute（waiting/running/outbox）在同一把锁下做准入和 25 并发许可，通过 outbox + NotifyDocuments/AcknowledgeNotifications 把 START/RETURN 决定可靠地送给 job。
- 设计与 reference 不同（job 向 account 申请许可，而不是 account 启动 child），但身份、持久性、无丢失、无竞态的保证等价，按规则 2 判 pass。
- 关闭流程完整：同锁拒绝新 offer、等待中的 job 收到 RETURN 后用持久 Timer 重新 offer，running 清空后 Flow 结束，下一个 offer 用 ALLOW_IF_NOT_RUNNING 开新 run。
- 被 operator stop 的 job 由 ReconcileDocuments 每 10 分钟用 describe_flow 回收槽位，符合 flow.md 对 top-level child 的 reconcile 规则。
- 无明显 Dex 规则违反。小问题：AwaitStartPermission 只等 Channel、没有超时；account Flow 若失败，等待中的 job 会一直等（reference 也有类似风险，rubric 未覆盖）。
- rubric 未覆盖的好处：重复 offer 幂等（按 job_id 去重）、重复 START 不会造成二次翻译、vendor key 用 translation number。
- 9/9
