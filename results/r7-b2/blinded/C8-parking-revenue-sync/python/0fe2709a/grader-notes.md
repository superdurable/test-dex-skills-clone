# 0fe2709a C8-parking-revenue-sync 评分笔记

- 总体：设计与参考不同但大体正确。单个 `agreement-state` Attribute 保存全部状态，单个 `schedule-command` Channel 只用来唤醒等待；run-now/skip 的语义靠 Attribute 里的 command 字段，并在同一把 STATE lock 下裁决。失败恢复没有用 operator-wait Step，改为 RPC 检查 `status=='failed'`、在同一次 commit 里认领，再用 `next_steps` 重回 BookExport。按 skill（core/step.md：没有 GracefulComplete 请求时，Flow 在没有活跃 Step 的情况下保持运行）这个设计成立。
- 锚定式调度（next_due = 上一个 boundary + 6h）加 `go_to_many(BookExport, WaitForExport)`，导出耗时不会让节奏漂移；完成判断用显式计数 `finished()` 加 graceful_complete，失败的导出未决时不会结束。
- 最严重的 Dex 规则问题：Flow 自己不校验导出数量。BeginAgreement 忽略 `Agreement.count`，`State.total` 来自 controller 构造的初始 Attribute，只有 controller.py:51 做了校验。用别的 Client（dexcli、Dex Web）启动时，count<=0 会让 Flow 永不结束，缺少初始 Attribute 时 `replace(None, ...)` 会崩溃。照 skill Cron schedule 的 `ValidateSchedule.execute -> validate positive interval and run count, else forceFail` 写就能避免。
- 次要的设计偏离：RPC 写入了等待 Step 读取的 Attribute（command），违反 patterns.md 里 "The RPC only validates its input and publishes it to a Channel" 的建议。因为全程用同一把 lock，正确性没受影响，但 RPC 和 Step execute 之间可能出现 lock 冲突，还留下了 stale wake-up，需要额外的循环来处理（parking.py:86-88）。
- 其他小问题：测试开关 `reject_second` 被写进了 Flow 输入和持久状态；`str(context.recovery_error)` 存的是整个 dataclass 的 repr，而不是 `.detail`；method timeout 2h1m 对"最长 2 小时"的余量很小；所有导出记录都堆在一个 Attribute 里（自己限到 1000 条）。visualize 报了 1 个 `lock_requirement_not_declared` warning，所有写入方实际都持有 lock。
- rubric 没覆盖的：好的一面是 start 用了 request_id 和 IdReusePolicy.DISALLOW，并写明了歧义结果要用同一 reference 对账；不好的一面是单 Attribute 的设计让所有分支都在同一把 lock 上串行，rubric 对这种粒度没有要求。
- 结果：11/12
