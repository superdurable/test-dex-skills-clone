# C12 ac2cc790 评分说明

- 整体质量：高。每个 gym 一个长期 `Gym` Flow；会员用每会员一个 AttributeMap instance（key 为 canonical card 的 SHA-256），controller 精确 load + lock 该 instance，无扫描；check-in 经 Channel 由单个 Step 串行追加到 `current` chunk，满 100 条在同一次 execute 内归档为不可变 chunk；分页 token 锚定序号区间，重复读取稳定。
- 最严重的 Dex 规则问题：会员写锁只在 controller 的调用时 `RPCInvokeOptions(lock_attribute_map_instances=...)` 里声明，`save_member` 定义本身没有声明锁（`dexcli visualize` 报 `lock_requirement_not_declared`，gym.py:47）。锁是协作式的，若其他调用方不带锁调用，`expected_version` 检查本身是 read-check-write，无法防止两个并发更新同时以同一版本写入而丢失一次更新。按 attribute.md "Every writer that must be serialized declares the same lock" 与 verification-handoff.md 的 declared lock requirement 指引，应在 AttributeMap 定义上声明 writes_require_lock 或在 RPC 定义层强制锁。
- rubric 未覆盖（好的）：输入校验（时区、waiver 日期）、`exists/missing/conflict` 显式结果、request ID 去重及其窗口限制、64 MiB `maxFlowStateBytes` 容量问题都在 README 中如实说明；关闭时 `force_complete_if_channels_empty` 先排空已接收的 check-in。
- rubric 未覆盖（不足）：check-in 是异步入日志，RPC 返回后需等待 Step 处理才能在分页中看到；每个 check-in 一次 Step 执行，百万级量下历史事件多，吞吐受单 Step 串行限制。分页每页最多 load 3 个 instance（current + 两个 chunk），不是一页一 chunk，但 rubric 允许。
- 无失败项，无需额外 skill 指引来避免失败。

9/9
