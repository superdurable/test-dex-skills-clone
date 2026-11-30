# beadaefe / C5-supplier-confirmation 评分说明

- 整体质量高：一个等待 Step 用 `Wait.any_of(CONFIRMATIONS, DECLINES, BUYER_CANCELLATIONS, Timer)`，Execute 用 `has_timer_fired()` 判定超时，fulfilment 在独立 Step 中用稳定 operation ID，结果存在 `OUTCOME` Attribute 并通过 `get_attributes` 读取，controller 处理已关闭的 run。compile 与 visualize 均通过。
- 设计接近 skills 中的 "locked round"：RPC 在与 Execute 共享的 `OUTCOME.lock()` 下把已受理的回复记入 `PENDING_REPLIES`（每种最多一条），Timer 先被选中时 Execute 在锁内按确认优先处理已受理回复；按 item 4 定义 (b) 通过（`CONFIRMATIONS` 在 AnyOf 中先于 `DECLINES`）。
- cancel RPC 在共享锁下、仅在 `OUTCOME` 为空且窗口开启时写入 CANCELLED，并在同一事务提交中 publish，符合 item 11 的变体。
- 最需要注意的点（不扣分）：Timer 时长由 `flow_started_at + 48h - datetime.now()` 在 Worker 上计算，RPC 的截止检查也用 Worker 时钟；两者都锚定 Dex 记录的 Flow 启动时间，属于结果等价，仅在 Worker 与 server 时钟偏差时有秒级误差。直接用 `Timer.by_duration(timedelta(hours=48))`（首个 Step 的等待即在 Flow 启动时开始）更简单。
- visualize 警告 `lock_requirement_not_declared`：两处写入其实都声明了 `OUTCOME.lock()`，但 Attribute 定义未声明 `writes_require_lock`，lint 无法证明；不是正确性问题。另有 `purchase-order` Attribute 只由 controller 在启动时写入、Flow 内未使用的警告。
- `_submit_reply` 用 "PENDING_REPLIES 已存在且两个 Channel 都为空" 推断等待已取走回复，逻辑正确但较隐晦；skills 的 reply window（定义 (a)，首个回复即关闭窗口）更直接。
- rubric 未覆盖：note 长度校验（1–280）、controller 对 `RpcLockConflictError` 的有限重试、closed-run retention 配置，这些都是加分项。
- 无失败项，无需引用 skill 指导来避免失败。
- 13/13
