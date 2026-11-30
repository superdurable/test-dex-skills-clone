# a23caada 评分说明（C18-translation-accounts）

- 总体质量：设计完整而且很细致。delivery Flow 负责持久地重复投递，account Flow 把等待列表和运行中的 slot 放在同一个带锁的 Attribute 里，translation 是自己的顶层 Flow。vendor 调用的 heartbeat、method timeout、cancellation 和幂等 reference 都正确，services log 里没有任何 reference 被重复 apply。
- objective compile=fail：失败的只是 workspace 里 `.local/install-check`、`.local/uv-cache` 下的副本，这些路径带点号，所以无法 import。`translation_service/*` 本身没有报错，算环境产物，不算代码缺陷。
- 最严重的 Dex rule 问题：`MonitorTranslation` 用 WaitFor Timer(2s) 加 self-GoTo，循环调用 `describe_flow` 来等一个 Dex 内部的 translation Flow（intake.py:74-93，app.py:105-116）。Python skill 写明 `describe_flow` "never poll it"，Polling pattern 也只用于外部系统。正确做法是 SubFlow，或者用 `wait_for_flow` 长等待。一次翻译几小时，每个 slot 每 2 秒记一条 history，long-lived run 的开销很大。
- 唯一失败项 4：close 之后 account run 永远不结束，只把 intake 改成 closed 然后 dead-end，不满足"then it shuts down"。另外 `ensure_account` 用 `IdReusePolicy.DISALLOW`，run 一旦结束（终止或失败）就再也开不起来，该 account 的文档会一直重试下去。
- 第 7 项按替代设计给过：在同一个 run 里重新打开 intake。新文档在加锁的 RPC 里入队，translation ID 和 vendor key 都来自文档本身。
- rubric 没覆盖到的好处：admission 回执、stop 和 retry 操作、结果不确定时把 slot 保留 6 小时、vendor 响应校验。
- rubric 没覆盖到的坏处：
  - `WaitToOffer` 被拒绝时固定每 3-7 秒重试一次，没有退避（delivery.py:39-40），账户长时间满载时会产生大量 history。
  - 500 个 Delivery 整体存在一个 Attribute 里，每次 RPC 都要重写整个值。
  - visualize 报了 `lock_requirement_not_declared` 和 `unreachable_step` 警告。
- 按 skill 做就能避免的问题：
  - 第 4 项：照 "Long-lived parent / Back pressure" pattern 做，用 N 个 worker Step 从 Channel 取文档，close 时通知 worker，最后一个 worker 结束时 GracefulComplete，再由投递 Step 用允许新 run 的 reuse policy 重新启动。
  - polling 问题：照 Python primitives 的 "describe_flow ... never poll it"，以及 Polling pattern 只用于外部系统的规定，改成等 SubFlow。

rubric_passed/rubric_total: 9/10
