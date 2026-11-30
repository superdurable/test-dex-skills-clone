# 22c109cc / C8-parking-revenue-sync 评分笔记

- 整体质量：较高。只有一个 Flow，`WaitForExport` 用 anchor 推算 6h 边界，用 `go_to_many` 让导出和下一次等待同时开始，所以节奏不会因导出耗时而漂移。账本 reference 是 `flow_id:number`，稳定。重试 3 次，`total_duration=7h` 盖得住 3 次 2h 的尝试。compile 和 visualize 都 pass，visualize 只有一个 `lock_requirement_not_declared` warning，说的是 `StartAgreement` 初始写入，这一步单独运行，不会并发。
- 最严重的问题：最后一次导出被 operator skip 时，如果前面还有导出在 booking 或处于 failed，`WaitForExport.execute` 会走到 `go_to(WaitForExport)`（parking.py:96）。6h 后它会新建第 count+1 次导出并真的记账，即使这时已经发出了 GracefulComplete 也一样，因为处于 WaitFor 的 Step 算 active。结果是超出协议次数多记一笔。
- 换了机制但判为通过的：人工恢复没有用 operator-wait Step，而是 `RecordFailure` 记录后 `dead_end`，Flow 保持打开（step.md:91），再由 `resolve_export` 在 STATE 锁内检查并认领，用 `next_steps` 重启 `BookExport`。每次失败最多只接受一个决定，也没有遗留消息。run-now 和 skip 合用一个 Channel 和一个 RPC，用参数区分，保证与两个 Channel 的设计相同。
- rubric 没覆盖的问题：所有状态放在一个 Attribute 里，导出列表随次数增长，所以作者把次数上限定为 1000，这是请求里没有的限制。`State`、`Decision` 这类 dataclass 名字太泛。`wait_for` 用墙钟算剩余时间，Worker 重跑时会重新计算，结果仍然正确。controller 直接用 agreement ID 当 Flow ID。
- 能避免失败的 skill 指引：`core/patterns.md` 的 Cron 模式规定最后一次出现不再开始下一次等待（skip 路径也一样）；`core/step.md` 说明 GracefulComplete 会等所有 active Step 结束，所以最后一次的每条路径都要终止调度分支，不能再 `go_to(WaitForExport)`。

rubric_passed/rubric_total = 11/12
