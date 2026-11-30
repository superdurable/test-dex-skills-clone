# C19 run 77819670 评分笔记

- 总体：解答不完整。workspace 只有 `GradingFlow.java`、`pom.xml` 和 `README.md`；README 自己写明 "the session coordinator and controller are not implemented"。
- 已交付部分：`GradingFlow` 单 Step 调用打分服务、写 `result` Attribute 并声明在 `PersistenceSchema`，编译和 `dexcli visualize` 都通过，本身没有明显 Dex 规则错误。
- 最严重问题：缺少 session Flow 和 controller。没有等待 Channel、没有限 10 的 worker 池、没有 2,000 上限的加锁 send RPC、没有 `ForceCompleteIfChannelsEmpty` 结束规则、没有计数 Attribute，也没有 Registry/Worker 启动代码。
- README 里的设计方向（有界 FIFO、序列化准入、原子检查 Channel 为空后结束）本身正确，但只停留在文字，不计分。
- rubric 未覆盖：`GradingFlow` 的 heartbeatTimeout 65 分钟但 Execute 里不发 heartbeat，等同于只靠 executeMethodTimeout；不扣分，仅记录。
- 若遵循 skill：dex-app-builder 要求交付完整进程代码加最小 controller 并用 `dexcli dev` 本地验证；按其 parallel-subflows（short-lived parent）模式即可覆盖 2-7 项，按 Dex rules 清单覆盖第 9 项。
- 按评分规则 4，依赖 session Flow 或 controller 的条目全部不通过，第 1 项因 grading Flow 没有被任何 session 启动或注册也不通过。

0/9
