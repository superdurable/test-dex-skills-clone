# 83ecbb13 / C13-archive-digitization 评分说明

- 总体质量高：BeginDigitization 用 `goToMany` 同时启动两条 lane，每条 lane 拆成 Admit Step（WaitFor 里 1 分钟 durable Timer + 唤醒 Channel）和 box 处理 Step，每次执行处理一个 box，两条 lane 都以 `gracefulComplete` 结束。compile 和 visualize 都通过。
- stop 设计比参考答案更强：`requestStop` 是 transactional RPC，持有 `stop-requested` 的锁；Admit Step 用 `executeLockAttributes` 共享同一把锁，所以 stop 和 box admission 之间有明确先后，不会多跑一个 box。正在运行的 box Step 从不被取消。
- 最严重的 Dex 规则问题（第 7 项）：外部服务调用没有幂等引用。`recognizeScannedText(readyAtMs, context)` / `correctScannedImages` 只接收时间戳，没有由 Flow ID + kind + box number 组成的 reference。服务成功、但 Dex 还没提交结果时，重试会再调一次真实服务，而服务端没有去重键。用 admission 时间戳推算完成时间只对 fake 有效，对真实服务没有意义。
- 第 11 项通过：设了 25 分钟 method timeout 和 45s heartbeat timeout，fake 每 10s heartbeat 并响应 `cancellationSignal`，重试有上限（5 次 / 150 分钟）。但 heartbeat 写在 fake 内部的轮询里，真实客户端如果是一次阻塞调用，需要另加后台 heartbeat。rubric 没有区分这两种情况。
- rubric 没覆盖到的好的地方：RPC 是幂等的（已经请求过 stop 就直接返回），controller 处理了 `RpcLockConflictError`、Flow 已结束等情况，start 用了 requestId 和 `IdReusePolicy.DISALLOW`。
- rubric 没覆盖到的小问题：两条 lane 的 Admit Step 都锁 `stop-requested`，两条 lane 之间会有很短的锁竞争（不涉及 progress Attribute，可以接受）。`LaneProgress.activeBox` 在 admission 时就写入，所以“进行中”从 admission 提交开始算。
- 怎样避免失败：照 skill `dex-app-builder/SKILL.md` 第 269 行（幂等 key 来自 Flow ID，不来自当前时间）和 `references/go/go.md:250`（“External effects use an idempotency key from durable identity”）做，就会给每次服务调用传 `${flowId}:${kind}:${box}` 这样的 reference。
- rubric_passed/rubric_total: 10/11
