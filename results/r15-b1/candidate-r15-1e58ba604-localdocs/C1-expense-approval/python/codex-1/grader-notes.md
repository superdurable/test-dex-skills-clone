# 2496104d C1-expense-approval 评分说明

- 整体质量高：Flow `ExpenseClaimFlow` 结构清晰，审批 RPC `submit_decision` 在 `claim-state` 锁下一次提交「校验角色 + 写决定 + publish」，并发决定只有一个生效，另一方得到 `accepted=False`；`AwaitManager.execute` 也持同一把锁并先查 status，覆盖了 Timer 与决定同时到达的竞态。
- 付款：`ReimburseClaim.execute` 用 `context.flow_id`（由 claim number 哈希得到）作为 reference；30 分钟 retry 用尽后走 `PayrollCooldown`（2 分钟 Timer）回到付款 Step，可覆盖数小时宕机。services 日志无同一业务键多次 applied、无多 reference。
- 截止时间：controller 在 submit 时用本地 `datetime.now()` 计算 deadline 写入初始 Attribute，WaitFor 用 `deadline - now` 生成相对 Timer，RPC 按 hard-cutoff 模式比较时钟。这与 skill「deadline 由应用计算并存入 Attribute」一致，结果等价；但锚点是 controller 本地时钟而非 Dex 盖戳的 `context.flow_started_at`，时钟偏差会轻微移动截止时间（记录，不扣分）。
- 最严重的 Dex 规则问题：付款和拒绝后都返回 `dead_end()` 而不 `graceful_complete`，Flow 永远处于运行状态（skill step.md「DeadEnd without a pending GracefulComplete keeps running」）。README 说明这是有意为之（防止 claim number 被复用），但代价是每个 claim 永久占用一个活跃 run；rubric 未覆盖此点。
- status Attribute 从不变为 `paid`，「paid」由 controller 根据 `payroll-payment-number` 推导；初始 status 也由 controller 在 start 选项里用同一阈值预先计算（与 `RouteClaim` 重复了业务规则）。按 rubric 字面仍通过，但直接读 Attribute（如 Dex Web）会看到 `approved` 而非 `paid`。
- `dexcli visualize` 给出 `lock_requirement_not_declared` 警告：`claim-state` 未声明 writes_require_lock；实际所有写入都持锁，属于可改进项。
- rubric 遗漏：Flow 不关闭、status 不含 paid、deadline 锚点选择，均未计分。
- 可避免问题的 skill 指引：step.md 关于 DeadEnd 与 GracefulComplete 的表格；python/primitives.md「用 `context.flow_started_at` 而非 `datetime.now()`」；Attribute 定义的 writes_require_lock 说明。

rubric_passed/rubric_total: 16/16
