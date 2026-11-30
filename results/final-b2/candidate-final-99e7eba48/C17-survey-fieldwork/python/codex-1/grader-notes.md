整体质量中等：fieldwork 是 top-level Flow，有稳定 ID 和 30 天 Flow timeout。study 用一个长达 31 天的 Polling Execute，并发对所有 child 调 wait_for_flow，用 heartbeat 保存检查点。flow.md:108 允许这种做法，所以 items 4/5 判通过。
最严重的 Dex 规则问题：依赖在构造之后才注入。StudyFlow(None, fieldwork) 之后，代码直接改 Step 对象的 client 字段（controller.py:25-30）。
其他风险：ObserveFieldwork 在 31 天里只有 5 次 attempt（study.py:69-70），每次 Worker 重启都会用掉一次。停止阶段的 terminal() 循环不发 heartbeat；child 关闭超过 2 分钟，这次 attempt 就会超时。分类 stopped 时部分依赖 heartbeat 检查点，而检查点不保证已存储。
rubric 没覆盖的：Polling Step 等 child 的开销和 attempt 预算，比报告 Channel + reconcile 方案差；fieldwork 只有收到 finish RPC 才去问 panel service。
失败项原因：
- item 6: agent-slip — dex-sdk/references/core/application.md:26 "Inject dependencies through constructors"，patterns.md:641 "Inject a Client provider through the Flow constructor"；agent 传 None 后再改字段。
8/9
