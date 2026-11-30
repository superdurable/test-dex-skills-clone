整体：紧凑的原型（README 自称 incomplete prototype）。顶层 TranslationFlow 兼做提交 Flow，账户 Flow 用锁保护的 waiting/active 列表发放 permit；路由、500 排队、持久重投正确，但关闭、重开和名额回收都不完整。
最严重的问题：名额只靠翻译成功后的 Release RPC 归还，失败或被 stop 的翻译永久占用名额且无 reconcile；Grant 给已停止的翻译会耗尽重试并让整个账户 Flow 失败。
rubric 漏掉的点：没有 stop/retry 操作；codec 的 decode 不做校验（`v as T`）；visualize 因单文件多 Flow 报 multiple_flows。
- item 2 失败：`agent-slip`。skills 对顶层子作业要求父侧用 AnyOf(报告, reconcile Timer) 定期核对子作业状态（dex-app-builder/references/core/flow.md:82-104）；参考的 Long-lived parent 骨架用 SubFlow 等待，失败也会回到 worker（patterns.md:207-231）。
- item 4 失败：`agent-slip`。Long-lived parent 骨架写明关闭后 sendRequest return false，worker 退回排队请求，所有分支结束后 Flow 完成（patterns.md:220-231）。
- item 7 失败：`agent-slip`。Partitioning 骨架写明账户不在运行时以 reuse = allow if not running 启动新 run（patterns.md:263-269）；代码用 DISALLOW 且 run 永不结束。
6/9
