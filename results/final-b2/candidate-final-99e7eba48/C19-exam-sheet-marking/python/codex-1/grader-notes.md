整体质量：可用但简陋，README 自称 prototype。单一 DispatchSheets 调度、top-level GradingFlow、COUNTS 锁计数，结束用 force_complete_if_channels_empty。
关键点：AcceptBatch 不写 waiting 计数，靠控制器在 start 时用 with_attribute(COUNTS, waiting=len) 初始化。如果不经过这个控制器启动（例如 Dex Web），waiting=0，调度器会 skip 并无限走 fallback 循环，第一批永远不被处理。这是脆弱点，但本控制器路径是正确的。
风险（未扣分）：
- grading 失败或被 stop 时不会报告，没有 reconcile（core/flow.md:91），slot 永久占用，session 不结束。
- RpcLockConflict 在控制器里没有捕获。
- Dependencies 是构造后赋值的 holder，而 skill 要求 Client 通过构造器注入（core/flow.md:87）。
- 一个 Step 里一次只处理一个 report 或一张 sheet。
skills 与 rubric 冲突（记录）：core/patterns.md Short-lived parent 要求 RPC 不加锁，rubric item 4 要求加锁；本 run 加了锁。
9/9
