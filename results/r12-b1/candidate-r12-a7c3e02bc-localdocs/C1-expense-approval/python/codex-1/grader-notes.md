# 84ae7d40 / C1-expense-approval 评分说明

- 整体质量高：金额分支、3 天 AnyOf(Channel + Timer) 升级、无期限的财务总监等待、带锁的 transactional 决策 RPC（检查状态 + 角色 + actor，再写状态并 publish）、稳定 reference 的 Reimburse 加 24h 重试和失败路线回环，结构都正确；controller 用 start_flow / invoke_rpc / get_attributes，拒绝结果通过 receipt 和退出码 2 告诉调用者。
- 最严重的 Dex 规则问题（未判失败）：`WaitForManager.wait_for`（expense_flow.py:116-117）用 `datetime.now()` 计算 Timer 剩余时长。截止时间锚定在 Dex 记录的 `flow_started_at + 3 days`，只受 Worker 时钟偏差影响，按 clock judgment 属于结果等价，记录在此。直接用 `Timer.by_duration(MANAGER_WINDOW)` 更简单。
- `record_decision`（expense_flow.py:220）也用 Worker 墙钟检查经理截止时间；它只拒绝新决定，不移动截止时间，锚点同样是 `flow_started_at`，结果等价，记录在此。
- rubric 没覆盖的问题：`review-state` 支付后仍是 `approved`，`paid` 由 controller 根据 `payroll-payment-number` 推导（controller.py:95-96）；直接读 Attribute 的其他客户端看不到 `paid` 状态值。按 item 10 字面判通过，但 Reimburse 同时把 review-state 设成 paid 会更清楚。
- `dexcli visualize` 给出 warning `lock_requirement_not_declared`（review-state 被 RPC 和两个 Step 写）；三处写入其实都持有 `STATE.lock()`，按 skills 应在 Attribute 上声明 `writes_require_lock` 来消除。
- `WaitForManager` 的 execute 重试只有 4 次 / 20s 且无失败路线；execute 只读写 Attribute，风险低，但锁竞争持续时可能让 Flow 失败。
- 好的方面：决策幂等（同一 decision_id 重试返回 accepted），重复提交用 request_id + ignore_already_started，不同内容的重复提交报错。
- 避免上述问题的 skill 指引：core/step.md 关于使用 Flow 起始时间而非墙钟的规则；Attribute 锁声明规则（writes_require_lock）。

rubric_passed/rubric_total: 16/16
