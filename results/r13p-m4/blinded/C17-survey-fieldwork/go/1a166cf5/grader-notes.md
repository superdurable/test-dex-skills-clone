# C17 1a166cf5 评分笔记

- 总体质量高：FieldworkFlow 为顶层 Flow（Flow ID 只由 fieldwork number 派生），study 在无锁 Execute 里用绑定完整请求的 RequestID + IgnoreError 启动，身份不符时记为 rejected 且不计入 quorum；对每个 admitted run 用 Timer 对账读取终态，quick 达到 quorum 后经带 run ID 校验的 RequestStop RPC 让 child 自己调 panel stop。compile 与 visualize 均通过。
- 未发现违反 Dex 规则的硬伤：WaitFor 只等 Channel/Timer，没有声明锁，所有 Attribute/Channel 都在 persistence schema 中。
- 最值得注意的问题（rubric 未计分）：默认轮询间隔 panel 5s、study 2s（cmd/survey/main.go:52），而 fieldwork 持续数天到数周；500 个 panel 时 study 每 2 秒执行 500 个 observe Step，长期负载过大。题目要求按文档时长设计，skill 中“按业务时长选择轮询间隔”的指导若被遵循可避免。
- panel 报 failed 时 FieldworkFlow 以 ForceComplete(outcome failed) 完成，Dex 状态是 Completed 而不是 Failed（fieldwork.go:152-153,207-211）；按业务结果判定可接受，但团队按 Dex 状态查询会看到 completed。
- 30 天 timeout 用 TimeoutHandler（soft timeout），仍需 Worker 和 panel 服务可用才真正结束；rubric 只要求 Flow timeout，故通过。
- run 绑定：study 跟踪 claim 的 run，通过 DescribeFlow 读最新 run；被替换的 run 只有经本方案 Retry（写入 record.Previous）才能读到终态，否则记为 unavailable 且不计入 quorum（study.go:294-297）。属于 run ties 业务选择范围，未计分。
- launch 失败只重试 45 秒就转 recoverPanelStart 并把 fieldwork 记为 failed（fieldwork.go:134,243-244），对暂时性 panel 故障偏激进，rubric 未覆盖。
- 服务日志里两个 fieldwork number 用两个不同 reference 各 apply 一次，是 stop 后 Retry 新 run 的预期行为，不是重复副作用。
- rubric 漏掉：轮询间隔与文档时长是否匹配、启动重试窗口、失败用 Dex Failed 状态表达。

9/9
