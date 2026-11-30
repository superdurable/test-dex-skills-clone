# C13 archive-digitization / 9090ca04 评分笔记

- 总体质量高：静态并行用 `go_to_many` 拆成 `ProcessOcrBox` / `ProcessColorBox` 两个 Step 类型，各自一箱一次 Execute、自循环推进；暂停是 WaitFor 里的 durable `Timer`；stop RPC 写 `stop-requested` Attribute，并向每个 kind 各发一条 Channel 消息把暂停中的链提前唤醒；Execute 在调用服务前检查停止请求，记录 `stopped_early` 后 `graceful_complete`，两条链都结束 Flow 才关闭。
- 幂等键为 `<flow_id>/<kind>/<box>`，进度 Attribute 与 `go_to` 在同一次提交里推进，重启不会重做已完成的箱子。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（第 11 项）：Execute 是同步 Python，服务替身代表的是一个阻塞、观察不到取消的调用，却没有自己的 client timeout。heartbeat_timeout（35m）、method timeout（40m）和有界 retry 都设对了，但 Dex 结束 attempt 后，Worker slot 要等这个阻塞调用返回才会释放。
- 第 11 项可避免：遵循 dex-app-builder SKILL.md 的 "Silent calls need a higher heartbeat timeout"（"a synchronous Python call ... its own timeout, set on its client"），以及 core/step.md 中给不能观察取消的调用单独设 timeout 的规则，或改用 async handler，就能避免。
- rubric 没覆盖的优点：用每个 kind 一个 Channel 在暂停期间提前唤醒停止，注释里说明了一条消息只能被一个消费者取走；`StartDigitization` 校验 box_count 范围；controller 用 Flow ID + request_id + `IdReusePolicy.DISALLOW` 防止重复启动同一 collection。
- rubric 没覆盖的小问题：`execute_retry` 的 maximum_attempts=3，箱子耗尽重试后整个 Flow 直接失败，没有失败路由，也没有记录哪一箱失败；`StopRequest.reason` 只存 Attribute，controller 没有读出来。

10/11
