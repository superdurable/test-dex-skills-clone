# 6eecae5a 评分笔记

- 整体质量中等：工程完整（controller、app、测试），但核心决定放在加锁的 RPC 里，等待 Step 只是被一个"已决定"Channel 唤醒。
- 最严重的 Dex 规则违规：RPC 用 datetime.now 比较截止时间并直接决定结果；Execute 不检查 has_timer_fired，把"无结果"当作超时。
- 截止时间被做成构造参数并在测试中缩短到 3 秒，按 owner 规则第 2 项失败；skills patterns.md 明确要求"用 Client skip Timer 测试，不缩短业务时长"。
- 确认优先无法保证：哪个 RPC 先拿锁哪个赢。
- rubric 漏掉的：RPC 设为 transactional 并带锁、controller 处理 RpcLockConflictError 重试，工程细节较好；fulfilment 桩返回固定引用 FULFIL-0001。
- 遵循 patterns.md "Deferred choice"（每种事件一个 Channel，按优先级声明，Execute 显式检查 Timer）和 rpc.md "Do not decide the outcome in the handler" 即可避免第 1、2、4、12 项失败。
- 9/13
