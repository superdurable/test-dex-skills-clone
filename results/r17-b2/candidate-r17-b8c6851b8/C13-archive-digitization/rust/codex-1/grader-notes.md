# 06bea571 / C13-archive-digitization 评分笔记

- 整体质量高：两个 lane 共用一个 Step type `AwaitBox`（带 `Lane` input），`AwaitBox` 负责暂停和准入，`ProcessBox` 每次只处理一个 box；`FinishDigitization` 用 `DONE.for_n(2)` 等两个 lane 都结束再 graceful_complete。compile 和 visualize 都通过。
- 停止边界比 rubric 要求更强：`AwaitBox` 的 `execute_lock(lane progress)` 与 `RequestStop` RPC 的锁互斥，所以 stop 提交之后不会再准入新的 box；暂停期间的 stop 通过 `STOP_WAKE` ChannelMap 提前唤醒。
- 时间预算正确：method timeout 23 分钟、heartbeat timeout 24 分钟，最多重试 5 次，失败走 `RecordBoxFailure` 后 dead_end，不会重新进入。阻塞的 reqwest 调用设了 22 分钟 client timeout（这是推荐项，已满足）。
- 没有严重的 Dex 规则违规。小问题：service reference 用的是 `collection_id` 而不是 Flow ID（services.rs:52）。只有在 `IdReusePolicy::Disallow`（main.rs:117）下，它才等同于按 run 唯一的 reference。
- rubric 没有覆盖的风险：`IdReusePolicy::Disallow` 加上固定的 Flow ID，意味着一个 collection 停止（比如额度用完）或失败之后，不能再开新的 run 继续处理剩下的 box。prompt 没有要求恢复，所以不扣分。
- rubric 没有覆盖的优点：box 失败时进度 Attribute 记录 `Phase::Failed{box_number,error}`，run 以 force_fail 结束，原因对档案员可见；controller 在 `RpcLockConflict` 时有退避重试。
- 服务日志：26 次请求，没有任何 business key 被 applied 多次。重启测试中 aborted_by_client 的 box 用同一个 reference 重试后只 applied 一次。
- 本次没有失败项，所以不需要追溯到具体的 skill 指导。
- 11/11
