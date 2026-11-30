# c06159b7 / C18-translation-accounts 评分笔记

- 总体质量高：三个 Flow 分工清楚（SubmissionFlow、VendorAccountFlow、TranslationFlow），25 个固定 worker Step 保证并发上限，admit/close/take/release 共用 `intake` 锁，close 后用 `graceful_completion_requested` 唤醒空闲 worker，排队文档以新 SubmissionFlow 交回，不丢失。
- 翻译任务选择 top-level Flow（Flow ID `TR-<document_id>`），由 account 的 Step 经 Client 启动，再用 `translationEnded` ChannelMap 加 5 分钟 Timer 对账来持久等待；rubric 允许这种设计，也天然避开了 SubFlow 跨 run 复用 ID 的陷阱。
- 没有发现严重的 Dex 规则违规。较弱的点：等待翻译结束靠 RPC 回报加轮询对账，比 SubFlow 等待更绕；每个 worker 每 5 分钟循环一次 AwaitTranslation，长时间翻译会让常驻 account Flow 的 history 增长较快（README 已承认未做轮换）。
- 次要问题：`translationEnded` 中没有 worker 消费的回报（如对账先释放后才到达的回报）会永久留在 Channel；`Deps`、`Taken`、`Finished` 等辅助类型名偏泛，按 Prefer Complete, Precise Names 应更具体。
- 拒收后的重试用 30 s 持久 Timer 循环代替 Step retry backoff，保证相同（持久、跨重启、无上限），按评分原则 2 判通过。
- 账户未运行时先 start（start input 只有 account_id）再在同一次尝试中调用 RPC，文档始终由 submission Flow 持有直到被接收，与「把文档作为 start input」保证等价。
- rubric 没覆盖的加分项：controller 支持按翻译号 retry/stop/查询，stop 后立即释放 account 槽位；vendor 幂等键用 `translation_number:run_id`，同一 run 内 Step 重试不会重复下单。
- rubric 没覆盖的风险：重复入队的同一文档会让两个 worker 跟踪同一翻译、各占一个槽位，只影响吞吐，不会超出上限。
- visualize 的 `lock_requirement_not_declared` 警告与解法无关：Python SDK 1.45.17 没有声明写锁要求的 API，而且 `intake` 的所有写入都持有锁。
- 若遵循 skill 中「SubFlow 承载子任务并持久等待」的建议，可以省掉回报 RPC 和对账 Timer，代码会更简单。

rubric_passed/rubric_total: 9/9
