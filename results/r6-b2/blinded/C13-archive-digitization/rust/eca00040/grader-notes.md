# eca00040 / C13-archive-digitization 评分笔记

- 整体质量高：`DigitizationFlow` 用 `go_to_many` 同时起两条链（`RecognizeTextInBox`、`CorrectColorsInBox`），每次 Execute 只处理一个 box 并 `go_to` 自己；WaitFor 用 Timer 做 1 分钟暂停；两条链都用 `graceful_complete` 结束；每个 box 的服务调用带 `flow_id-collection-kind-box` 幂等 key；compile 和 visualize 都通过，没有 diagnostics。
- 最严重的 Dex 规则问题：`BeginDigitization`（`src/flow.rs:162`）写 `STOP_REQUESTED=false`。如果 Flow 已经启动、但起始 Step 还没提交（比如启动时 Worker 不在线）时调用了 stop RPC，`stop-requested=true` 会被覆盖，stop 请求丢失：box 2 的 `any_of` 消费掉 `stop-wakeup` 消息后，Execute 读到的是 false，于是两条链会把所有 box 处理完。题目要求 "at any time" 都能停，所以第 4 项判 fail。
- 同样的问题也影响状态：Begin 还会把 `ocr-state`/`color-state` 初始化为 `running`。不过 kind 的 Step 在 Begin 之后才开始跑，这部分不会冲突。
- 加分点（rubric 没覆盖）：WaitFor 用 `any_of` 让 Timer 和每个 kind 自己的 `stop-wakeup` Channel 竞争，暂停期间的 stop 能立刻生效；Attribute 仍然是唯一事实来源。
- 加分点（rubric 没覆盖）：用 `on_execute_failure_proceed_to` 把重试用尽的 box 交给失败记录 Step，状态记为 `failed`，不影响另一条链；controller 的 start 带固定的 request ID、`IdReusePolicy::Disallow`，并且允许重复调用。
- 读状态用的是只读 RPC。它不加锁、不是 transactional、不返回 effect，所以 Flow 关闭后，保留的 run 仍然能响应（dex-sdk 1.45.8 `client.rs:298-301`），这样做没问题。
- rubric 没覆盖的小问题：`stopped_early` 是从 state 字符串推出来的，`failed` 也算 stopped early。这是 README 里写明的假设，可以接受。
- 怎么避免这个失败：按 skill `dex-app-builder/references/core/patterns.md` 的 "Control Long-Running Work" 走——"Apply a default when a control is unset, at read time. A default written by the start Step could overwrite an RPC that arrived first."。也就是起始 Step 不写 `stop-requested`，读的时候把 None 当 false 处理（`handle_box` 已经用 `== Some(true)`，删掉第 162 行就够了）。参考答案也没有在起始 Step 写这个标志。

rubric_passed/rubric_total: 10/11
