# eb76b132 / C13-archive-digitization 评分说明

- 整体质量高：`BeginDigitization` 用 `go_to_many` 同时启动 `OcrBox` 和 `ColorBox` 两个独立分支，每个 Execute 处理一个 box，然后 `go_to` 自身并带上下一个 box 号；1 分钟暂停放在 WaitFor 的 Timer 里；stop RPC 写 `stop-requested` Attribute，并向每个 kind 各自的 Channel 发消息，用来提前结束暂停；两个分支都以 `graceful_complete` 结束。
- 调用了提供的真实服务（`DEX_TEST_SERVICES_URL`），没有自写 stand-in。reference 为 `<kind>-<collection>-<box>`，与 Flow ID 一一对应；请求日志里 8 次调用均为 applied，没有重复 key。
- 没有发现违反 Dex 规则的问题。WaitFor 只读 Attribute、等 Timer 或 Channel；所有 Attribute 和 Channel 都已在 schema 中声明。
- 超出 rubric 的优点：用 `on_execute_failure_proceed_to` 把重试耗尽的 box 路由到 `OcrFailed`/`ColorFailed`，记录失败原因，并在状态中标为 stopped early；暂停期间收到 stop 会立即结束暂停；controller 用稳定的 `request_id` 和 `ignore_already_started`，重复 start 不会出错。
- 可商榷之处（rubric 不扣分）：retry `total_duration=7 days` 有上界但很长。同步 urllib 调用无法感知取消，但设置了 45 分钟的 client timeout，符合推荐。导入了 `dead_end` 但没有使用。
- 可商榷之处（续）：同一 collection 再次数字化时，reference 会与上一次相同而被服务去重。这一点与参考答案用 Flow ID 生成 reference 的效果相同，prompt 也没有描述这种情况。
- rubric 未覆盖：失败分支的语义（失败算作 stopped early），以及 stop 时剩余 Channel 消息无人消费（无害）。
- 没有失败项，因此没有需要对照的 skill 指引。

11/11
