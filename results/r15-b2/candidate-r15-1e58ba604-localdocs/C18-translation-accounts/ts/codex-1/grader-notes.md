# 9a2c45e1 / C18-translation-accounts 评分说明

- 总体：设计跟参考答案不同，但正确。Translation 是一个顶层 Flow，ID 用 translationNumber；vendor 的 idempotency_key 按文档取值。account Flow 把 waiting 和 running 列表放在一个加锁的 `account-state` Attribute 里，用事件驱动的 DispatchTranslation 管 25 个 slot。超时、取消、bounded retry 都写对了。compile 通过。visualize 在 job.json 里记为 `error`（工具本身失败，`visualizeFiles` 为空），所以这里记为 skipped，不算方案的问题。
- 最严重的 Dex 规则问题：等待队列放在一个 JSON Attribute 里，没有用 Channel（skill `core/channel.md`：“Use a Channel for queued intent”）。每次 admit、dispatch、release、close 都要抢同一把锁，再整块重写最多 500 个 ID（`flow-shapes-and-state.md:121` 建议频繁写入的 RPC 改为 publish 到 Channel）。在锁冲突下 RPC 失败成 busy，只能靠 submission 的 Timer 重试。功能上没有丢数据、也不会漂移，所以 item 3 判 pass。
- 轮询成本偏高：ObserveTranslation 对每个 slot 每 3 秒查一次 describeFlow，一次翻译最长 6 小时。AwaitDispatch 对每个等待中的 submission（最多 500 个）每 3 秒查一次 findChild 加 describeFlow。refusal 之后固定 5 秒重试，没有 backoff。这些都会让 history 和 Server 负载很大。rubric 没有对此扣分（按 `flow.md:118`，按 run ID 轮询顶层子 Flow 的状态是允许的写法）。
- rubric 没有覆盖的好的地方：stop/retry 按 translation number 处理（`previousRunId`，即 retry number）；AwaitUncertainVendorCall 在 vendor 结果不确定时继续占着 slot；vendor 响应做了校验；HTTP 调用在 cancellationSignal 之外还加了 client timeout。
- rubric 没有覆盖的风险：operator retry 用的是同一个 idempotency_key（translationNumber），vendor 会把它当成同一次翻译，返回已有结果（服务日志里有 1 次 duplicate）。所以失败后 retry 不一定真的重新翻译。这是业务上的取舍，不计分。
- 没有失败项。如果按 skill “Channel for queued intent”和“route frequent appenders through a Channel”来写，可以避开上面那个锁争用问题。

10/10
