# C17 c101ccf7 评分笔记

- 总体：结构简洁正确。`FieldworkFlow` 是独立的 top-level Flow，Flow ID 就是 fieldwork number；panel 的 start、status、stop 调用都放在 Execute 里，WaitFor 只返回 Timer 或 Channel；30 天用的是 Flow `timeoutMs` 加 `handleTimeout`；study 用 reconcile Timer 通过 Client 读子 Flow 的终态，并把结果写进 Attribute。整个设计没有用锁，也没有 study RPC，所以第 9 条的锁规则不会被违反。
- 最严重的 Dex 规则问题（第 1 条）：`startFieldwork` 把 `FlowAlreadyStartedError` 当成「加入已有 run」（study-flow.ts:74），没有核对已持久化的 `identityAttr`。结果是，别的请求或别的团队拥有的同号 fieldwork 也会被跟踪、计入 quorum，quick study 收尾时还会被 stop。设计里没有 rejected admission 这个状态。按 skill「Child jobs with their own identity」的 claim 规则，先核对 business identity 再 claim，就能避免这个问题。
- fieldwork number 是 `FW-<study>-<panel>`，没有加长度前缀。study `1-a` 加 panel `b` 与 study `1` 加 panel `a-b` 会撞号，正好落到上面这条缺口里，被误加入。
- rubric 没覆盖的 bug：`MonitorFieldwork.read` 先读 `outcomeAttr`，再调 `describeFlow`（study-flow.ts:127-133）。如果子 Flow 恰好在这两次读之间写完 outcome 并 completed，study 会把一个有 response count 的 panel 记成 failed，而且之后不会再读。先 describe 再读 Attribute，或者在 status 非 running 时重读一次 Attribute，就能修好。
- 其他观察：子 Flow 遇到 panel failure 时 gracefulComplete，failure 只记在 outcome 里，Flow 状态显示为 completed。按业务语义判第 2 条通过。quick study 的 stop 吞掉了 `invokeRPC` 的全部错误，但 panel 已经 stop，子 Flow 下一次轮询时也会结束，所以影响不大。
- 其他观察：轮询间隔默认 10 秒，study 每次轮询要对每个 panel 发两次 Client 读；500 个 panel、跑几周的话负载偏高。不计分。
- Objective：compile 通过。job.json 里 visualize 是 "error"，且 visualizeFiles 为空，score.json 记为 fail。可能原因是 `typescript ^7.0.2` 与分析器不兼容，这只是推测，没有验证。
- services log：FW-9-z 被 applied 两次，用的是两个不同的 reference，来自 stop 之后重新开的新 run。这符合 panel 的语义，不是重复效果。

rubric_passed/rubric_total = 8/9
