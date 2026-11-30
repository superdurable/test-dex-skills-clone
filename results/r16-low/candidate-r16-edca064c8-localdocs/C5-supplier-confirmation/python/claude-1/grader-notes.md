# ca6f4335 / C5-supplier-confirmation 评分说明

- 整体质量较高：单个等待 Step 用 AnyOf(确认、拒绝、买方取消、48h Timer)，三个 RPC 共享 `answer-window-closed` 锁，锁住的 Execute 关窗并路由，履约调用放在下一个 Step 并以采购单号为键；controller 覆盖 start/confirm/decline/cancel/wait/读状态，关闭后的 RPC 有处理。
- 设计取舍：RPC 不在第一份回答时关窗，而是让锁住的 Execute 关窗，并在 consumed 结果加 `pending_messages` 中按"确认 > 拒绝 > 取消"排名。这既不是 rubric 的 4(a)（首个提交即关窗），也不只是 4(b)；它对应 skill `control-structures.md`"Arbitrate by business priority"表中的"Rank every event admitted before the decision closes"，加上 reply window 的 soft cutoff。按评分规则 2 视为等价机制，第 2、3、4 项通过并在理由中注明。
- 后果：在等待已选中拒绝或 Timer、但锁住的 Execute 还没开始之间提交的确认会改变结果；这在 soft cutoff 定义下成立，README 也写明了。
- 没有严重的 Dex 规则违规。
- 次要问题（rubric 未覆盖）：`RpcReply.accepted=True` 只表示已接收，后来可能输掉排名，命名容易让调用方误解；锁住的 Execute 没有失败路由，5 次失败后 Flow 直接失败且窗口不会关（skill 的 locked round 要求加失败路由）；`po-number` Attribute 只在启动时写入、从未读取（visualize 给出 unused_resource 警告）。
- rubric 遗漏：没有为"窗口在 Execute 关闭并对已接收回答排名"这种设计写明判定标准；建议在第 2/3/4 项加入 locked round / soft cutoff 变体。
- 测试：测试连真实 server 和 mock 服务，services log 显示 3 次 hand_over，每个 key 只 apply 一次。

13/13
