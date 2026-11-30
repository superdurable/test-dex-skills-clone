# a35f95e5 (Python, hand-written Flow)

- 总体质量高：一个员工一个长期 Flow，50 条一块的分块历史，归档块不可变、永不删除；分页 RPC 用 per-call load 只加载一块；摘要带 summarized_through；审批用按 call id keyed 的 ChannelMap 加 digest；扣卡 Step 独立、SYNC、复用引用重试，用尽后按引用查询再记录 unknown。
- Stop 设计正确：RPC 不加锁所以从不被阻塞，只取消 GenerateAnswer 和 AwaitApproval；ResolveStoppedTurn 在同一组锁下处理 TOOL 状态（交给扣卡 Step 结束后收尾），并再次取消与提交赛跑的 Step。
- 次要问题（不计分）：GenerateAnswer 在模型调用期间持有 WRITER_LOCKS；SummarizeOlderMessages 只看 previous+current 两块，未摘要部分超过约 100 条时（例如连续被 Stop 的回合不触发摘要）会跳过消息直接推进 summarized_through；快照 RPC 本身不含历史，要和 history_page 一起读。
- rubric 漏掉：摘要范围与实际被摘要的消息是否一致。
- 失败原因分类：无失败项。
- 10/10
