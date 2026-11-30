# 9ba7faf3 / C13-archive-digitization 评分笔记

- 整体质量高：`OpenCollection` 用 `Join` 把两种工作分成两条独立分支（同一 Step type + `Lane` input），`AdmitBox` 在 WaitFor 用 durable `Timer`（与 stop Channel any_of）做 1 分钟间隔，`DigitizeBox` 每次 Execute 只处理一个 box，`CloseCollection` 等所有分支结束后才完成。
- stop 边界比参考答案更强：`AdmitBox` 的 `execute_lock(STOP_REQUESTED.lock())` 与 RPC 共用 lock，stop 提交后不会再放行下一个 box。
- 最严重的 Dex 规则问题：无。
- 参考号用 `city-archive/<kind>/<collection_id>/<box>`，不含 Flow ID；因 Flow ID 固定为 `city-archive-digitization`，collection ID 起到了区分 run 的作用，同一 collection 重跑时服务端去重，符合"已完成的 box 不再处理"。按等价设计判 pass。
- rubric 未覆盖的不足：固定 Flow ID 使同一时间只能跑一个 digitization（第二个 collection 在前一个运行中会启动失败）；prompt 未描述并发，不扣分，但不利于扩展。
- rubric 未覆盖的优点：4xx 确认拒绝与重试耗尽（`on_execute_failure_proceed_to(RecordBoxFailure)`）都记录到 per-kind `error` 并结束分支，最后 `force_fail`；`execute_durability(Sync)`；controller 对 `RpcLockConflict` 有限重试；跨 collection 的首 box 也等待间隔。
- 时间预算：method/heartbeat timeout 23 分钟，retry 总时长 4h，blocking reqwest 设了 22 分钟 client timeout（Rust 阻塞 I/O 无法观察 cancellation，已有 client timeout，符合推荐）。
- 服务日志：无重复 applied、无多 reference；一次 `aborted_by_client` 后以相同 reference 重发，验证了重启幂等。
- 无失败项，无需额外 skill 指引。

11/11
