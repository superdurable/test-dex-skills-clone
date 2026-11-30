# C14 / 91a27c41 评分笔记

- 整体质量较高：首个结果胜出（`GoToMany` + `cancel_sibling_step`）、有上限的重试加 `on_execute_failure_proceed_to(&AbandonGeocoder)` 的 `DeadEnd` 失败路由、五个分支的 Join `fork`、`for_branches(2)` 加取消、稳定的派车 reference，这些都对；compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：落选的 provider 请求和被撤回的 station 请求都没有收到 Step 的取消信号。`geocode`/`roster`（src/flow.rs:119、:181）调用时既没有传入 `is_cancelled`，也没有单独的短超时，只在调用返回后检查 `c.is_cancelled()`。真实接入后，按分钟计费的 lookup 和被占用的 crew 会一直挂到对方回复，违背“立即结束”和“立即撤回”。这导致第 1 项和第 5 项都不通过。
- 遵循 skill `core/patterns.md` 的 First-win 一节（“Each loser watches its Step's cancellation signal. Pass it to calls that accept cancellation; otherwise use short call timeouts...”）和 `rust/primitives.md`（“give each call a short timeout and check context.is_cancelled() after it returns”）就能避免。README 承认需要 transport cancellation，但服务函数的接口没有为此预留参数。
- rubric 没覆盖到的优点：Flow ID 用事件编号，request_id 由编号和地址哈希得到，并设置 `IdReusePolicy::Disallow` 和 `ignore_already_started`，所以重复上报可以幂等 attach，换了地址则会被拒绝；`SELECTED` Attribute 在派车前单独提交。
- rubric 没覆盖到的小问题：provider 存在 `Location` 结构体里，没有单独的 Attribute（仍然算可读）；`cancel_step(&RequestCrew)` 是 Flow 范围的取消，不是 sibling 取消，只有一轮时结果相同，以后加轮次会误伤；起始 Step 叫 `LocateAddress`，实际只负责 fan-out，名字略不准确。
- 8/10
