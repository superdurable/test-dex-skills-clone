# 602d994f / C18-translation-accounts 评分笔记

- 总体：设计与参考不同但正确。VendorAccountFlow 用一个加锁的 `INTAKE` Attribute（waiting/active 列表）做 25 并发上限和 500 等待上限；翻译是顶层 `TranslationFlow`，账户 Step 通过 Client 用稳定 ID `translation-{number}-{attempt}` 启动并用 Timer 轮询终态；SubmissionFlow 一直持有文档直到看到翻译 Flow 存在，因此关闭时丢弃 waiting 列表也不丢文档。compile、visualize 均 pass。
- 最严重的 Dex 规则问题：外部 vendor 的替身用 Dex Timer 模拟处理时间（translation.py:57 `Timer.by_duration(self.vendor_delay)`），违反 SKILL.md "A stand-in for an external service ... is never modeled as a Timer"；真实 vendor 应走 Polling pattern（长 Execute + heartbeat 或有界 WaitFor Timer 循环，每轮一次短调用）。
- 其他问题（rubric 未覆盖）：
  - 等待队列存在单个 Attribute 值里（最多 500 个 Ticket，每次变更整体重写），而 channel.md 建议排队意图用 Channel；虽有界，但偏离推荐做法。
  - 每个已入队的 SubmissionFlow 每 ~20-27s 用 Client `describe_flow` 轮询账户和翻译 Flow，可能持续数小时甚至数天（4×500 个），history 与服务端负载偏重；参考设计里提交 Flow 被接收后即结束。
  - `translation-status` 由 RPC 和多个 Step 写入，但未声明 `writes_require_lock`（visualize 警告 lock_requirement_not_declared）；按当前相位逻辑没有丢失更新，但应声明。
  - OfferDocument 内用进程内 `asyncio.Lock` 平滑并发，非持久，仅为优化，无害。
- rubric 没覆盖的优点：controller 提供按翻译编号查询、停止、重试（attempt 递增并保留新 Flow ID），提交号可用 `--number` 幂等重放并检测负载冲突；关闭期间已预留的启动按"已开始"处理。
- 若遵循 SKILL.md "Silent calls need a higher heartbeat timeout" 一节和 Polling pattern，就不会用 Timer 模拟 vendor；遵循 channel.md "Use a Channel for queued intent" 可避免把队列放进单个 Attribute。
- 结果：9/9
