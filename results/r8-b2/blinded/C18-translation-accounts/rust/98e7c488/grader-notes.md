# C18 98e7c488 评分说明

- 整体质量：设计完整且思路清晰。SubmissionFlow 持有文档并持久重试，VendorAccountFlow 用单一 Attribute（FIFO + active 集合）加一把锁串行化 offer/close/dispatch/release，TranslationFlow 是带稳定 ID 的顶层 Flow，编译和 visualize 均通过，controller 覆盖提交、查询、停止、重试、关闭和账户计数。
- 与参考答案不同的机制（均按同等保证判通过）：用单 dispatcher + wake Channel 代替 25 个 worker Step；等待队列放在 Attribute 而非 Channel（同锁更新，不漂移）；翻译用顶层 Flow 加 Timer reconcile 而非 SubFlow；重开账户时不传文档为 start input，而由 submission 下一轮重新 offer。
- 最严重的 Dex 规则问题：controller.rs:174-185 的 `submit --number` 重放使用 ignore_already_started，但不核对已存储的文档；同一编号换了文档也会“成功”并回显新文档的账户，违反 skill「ignore-already-started 只在存储的业务身份匹配时才认领」的规则。
- 次要问题：ReconcileTranslation 每 2 秒轮询一次子 Flow（account.rs:24,304-319），数小时的翻译会给长期运行的账户 Flow 写入大量 history；skill 允许 reconcile Timer，但更推荐子 Flow 通过 RPC 回报、Timer 只作兜底且间隔放长。
- 次要问题：被拒提交以固定 2-4 秒间隔无限重试（submission.rs:117），满账户时大量 submission 会持续抢 ACCOUNT_STATE 锁（RpcLockConflict），缺少退避；skill 的 Polling 规则建议有界循环，rubric 期望退避。
- rubric 未覆盖的优点：offer 对重复编号去重（account.rs:124）、close RPC 带 run_id 防止误关新 run、ConfirmLaunch 先读账户再读翻译以避免竞态、operator stop 的翻译也会释放槽位。
- rubric 未覆盖的缺点：close 时立即清空等待队列，这些文档要等 ConfirmLaunch 的 30 秒 Timer 加旧 run 结束后才回流，延迟比参考答案逐条交还更大。
- 若遵循 skill「Child jobs with their own identity」中“子 Flow 通过 RPC 回报”的建议与 Polling 的有界/退避建议，可避免上面两个次要问题；遵循 already-started 身份核对规则可避免 controller 问题。

9/9
