# 7ad31e4d (TypeScript) grader notes

- 整体质量高：翻译 job Flow 自身承担持久投递（Timer 重投），账户 Flow 以 Channel size 做 500 上限、以授予槽位的 RPC 做 25 并发上限；关闭时唤醒空闲 dispatcher、交还等待文档、等运行中翻译结束后用 forceCompleteIfChannelsEmpty 结束 run。
- 无明显 Dex 规则违规。设计与参考不同（job 主动向账户排队、账户用 RPC 授予槽位），但满足同样的持久性与上限保证。
- rubric 未覆盖：ServeIntake 的 Execute 不持有 intakeLock，读取的是快照，关闭与授予之间存在窄窗口（按 rubric "已取走的文档算已开始"判过）；ReconcileRunning 每 10 分钟一次 Timer 循环累积 history；每个文档账户与 job 之间多次 RPC 往返。
- 无失败项。

9/9
