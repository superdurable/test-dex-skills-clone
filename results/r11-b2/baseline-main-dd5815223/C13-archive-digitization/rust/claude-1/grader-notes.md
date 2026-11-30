# C13 grader notes (run 1c99b5a9)

- 总体质量高：`StartDigitization` 用 `go_to_many` 起两个独立 Step 类型 `OcrBox`/`ColorBox`，每次 Execute 只处理一个盒子并带 `box_index+1` 转到自己；1 分钟暂停是 WaitFor 里的 durable Timer；停止 RPC 写 `stop-requested` Attribute，Execute 在服务调用前检查；所有分支都 `graceful_complete`。
- 比参考更好的点：每条 lane 有自己的 stop Channel（`ocr-stop-signal`/`color-stop-signal`），和 Timer 用 `Wait::any_of` 竞争，停止能立即唤醒正在暂停的 lane，正符合 skills `core/attribute.md`「每个并行消费者各自一个 Channel，Attribute 记录事实」的规则。
- 额外加了 `on_execute_failure_proceed_to` 失败路由（`OcrFailed`/`ColorFailed`），一条 lane 失败不会拖垮另一条，rubric 未评分但是好设计。
- 没有发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：controller 的 `stopped_early` 把 `failed` 也算作提前停止（`src/main.rs:119`），README 已说明；`stop` 重复调用会在 Channel 留下未消费消息，无害。
- 第 11 项：服务调用是同步阻塞函数（`fn(&str, u32)`，`src/flow.rs:62`），无法观察取消，也没有 client 侧超时；按 rubric 这是建议项、不扣分，但真实服务应加调用超时。
- start 使用 `request_id` + `ignore_already_started`，重复启动幂等，好。
- rubric 遗漏：没有检查失败路由和停止期间暂停被打断的行为（这里两者都处理得当）。

11/11
