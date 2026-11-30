# C18 5d8882f0 评分笔记

- 总体：设计与参考不同但正确。每份文档一个顶层 `Translation` Flow（兼任 submission），`VendorAccount` 用 INTAKE Attribute 中的 waiting/running 列表在同一把锁下做 25 槽信号量和 500 上限；close 后等待中的文档由各自 Flow 持有并自动重投，重新打开账户。编译和 visualize 都通过，服务日志无重复 apply。
- 最严重的 Dex 规则问题：跨 Flow 高频轮询。`ObserveTranslation`（account.py:52）每 20 s 对每个运行中的翻译做一次 `wait_for_flow` 并 GoTo 自身，6 小时约 1000 次 Step 执行，长期运行的账户 Flow history 持续增长；排队中的文档每 12-16 s `describe_flow` 账户，被拒的文档每 2-6 s 重投且没有退避。违反 SKILL.md "Flow boundaries" 和 flow.md 问题 4（每次 poll 都跨 Flow 调用时应合并或改用 RPC 回报）。按 flow.md "Child jobs with their own identity"，子任务完成时用 RPC 向账户回报（或用较长 Timer 对账），就能避免。
- 被拒重试用固定间隔 Timer 循环代替 Step retry 退避：持久、不丢，但 500 满载时负载大；rubric 只看保证，未扣分。
- `translation-state` 的写入都持有 `STATE.lock()`，但没声明 `writes_require_lock`，visualize 给出 `lock_requirement_not_declared` 警告。
- 外部终止的翻译 Flow（OUTCOME 未写）会让槽位被 `HoldUncertainSlot` 占 6 小时，属保守设计；rubric 未覆盖。
- 优点（rubric 未计）：vendor 4xx 走失败路由、重试耗尽后保留槽位 6 小时以防在途调用、stop 能从等待列表撤回、retry/stop/status 按 translation number 提供。
- rubric 未覆盖：轮询带来的 history 增长和跨 Flow 调用开销。
- Python async 调用加了 `asyncio.timeout`，取消能传到调用。

10/10
