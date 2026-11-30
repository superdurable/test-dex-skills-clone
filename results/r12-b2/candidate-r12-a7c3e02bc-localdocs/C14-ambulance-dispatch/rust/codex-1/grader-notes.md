# C14 b8f19a77 评分笔记

- 整体质量高：编译和 `dexcli visualize` 通过（仅一条 `unused_resource` warning，`incident` 由 `initial_attribute` 写入，无害）。业务流程完整：三路 geocoding、五站求援、两站派车、稳定引用的幂等派车、可读的 Attributes 和 controller。
- 设计选择：first win 与 partial join 都用了 Channel + 收集 Step（`SelectLocation`、`SelectCrews`），没有用「赢家自己 `cancel_sibling_step`」和 Join `forBranches(2)`。因为收集 Step 与分支同源（`from_step_execution_id` 相同），sibling cancel 有效，并且取消与写 Attribute 在同一个 decision 里，没有重复发布也没有竞态，所以按结果等价判过。
- 代价：赢家 publish 之后要再经过一个 Step 才发出取消，输家请求会多计费一小段时间。skill `patterns.md#first-win-parallel-steps` 和 `#partial-join-and-reset` 推荐的写法能少这一跳。
- 没有严重的 Dex 规则违反。WaitFor 只构造 Condition；Channel、Attribute、AttributeMap 都在 schema 里声明；lookup 和 station Step 设了 300s 的 method 和 heartbeat timeout，fake 每 25ms 轮询一次 `context.is_cancelled()`，能中止正在进行的调用。
- Rust 的阻塞调用：fake 能感知取消，所以不需要 client timeout。真实 provider 的 HTTP 调用仍然建议加 client timeout。
- 额外优点：fake ledger（sqlite）模拟了请求的打开、撤回和派车「提交后超时」，并且在 `RequestStations` 和 `WithdrawOtherRequests` 里显式撤回外部请求。
- rubric 没覆盖的地方：一是 `StartGeocoding` 在启动 Step 里统一 `open_requests`，与 lookup 分离，不算错但多了一处外部写；二是 `SelectLocation` 用 `cancel_step(AbandonLookup)` 做 Flow 级取消，可能中断失败 provider 的撤回记录，好在 `RequestStations` 会再撤回一次。
- rubric 第 9 条写的是「number 和 address 派生 Flow ID」，参考答案只用 number。本解答用 number 的哈希作 Flow ID，address 进 request_id 并做冲突校验，判过。
- 10/10
