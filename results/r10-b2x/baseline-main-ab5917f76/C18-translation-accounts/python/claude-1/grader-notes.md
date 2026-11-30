# 1e3bb24c / C18-translation-accounts 评分笔记

- 总体质量高：三个 Flow 分文件，账户 Flow 基本照 skill 的 long-lived parent 骨架实现（25 个 HandleRequest worker、`AnyOf(REQUESTS.for_one(), graceful_completion_requested())`、`close_intake_now` 与 `send_request` 共用 `ADMISSION` 锁、关闭后用 `ReturnRequest` 新开 SubmissionFlow 交还文档）。翻译是顶层 Flow，ID 来自提交号，靠 `FINISHED` ChannelMap 回报 + 60 s Timer 对账来等待，设计正确。
- 最严重的 Dex 规则问题（item 6）：`OfferToAccount` 每次重新提交都用同一个 RPC request ID `f"{submission_id}-offer-{offers}"`（`submission_flow.py:72`），而 `send_request` 是 locking RPC。Dex 会记录第一次的 `False` 拒绝并对同一 run 的同 ID 调用直接回放，账户 run 关闭后也照样回放（不会变成 NotFound）。结果：因为 500 满被拒的文档在该 run 上永远被拒；关闭排空期间被拒的文档（包括被交还的文档）也不会自己重开账户，只能等别的新文档重开 run 后才进得去。文档没丢，但"之后自动再提交"实际上不成立。
- 次要问题：`OpenIntake` 无条件写 `Admission()`（`vendor_account_flow.py:67`），会覆盖第一个 Step 之前到达的 close（参考答案的第 6 条调整专门处理了这个）；`ReleaseAfterAwaitFailure` 在 describe_flow 连续失败后释放名额，翻译可能仍在跑，极端情况下会超过 25。
- visualize 的 `locked_method_external_call` 警告是误报（`_admission` 只构造 dataclass `Admission`），不扣分。
- rubric 没覆盖的好的方面：StartTranslation 在 already-started 时按存储的 submission_id 核对身份，否则记为 rejected，符合 skill 的子任务身份规则；controller 提供按翻译号 look up / stop / retry。
- rubric 没覆盖的坏的方面：同一个 request ID 误用也出现在 `start_submission` 的设计意图里，但那里每次交还 `offers+1`，所以没问题；问题只在拒绝后的重试。
- 可避免失败的 skill 指引：`references/core/rpc.md` "Retries and request identity" 只说"一次逻辑调用的每次尝试用同一个 ID"，没有说明 locking/transactional RPC 会记录并回放"拒绝"这一回复，被拒后的再次提交是新的逻辑调用、需要新 ID（例如带上尝试序号）。这是 skill 的缺口；SDK 文档 `RPCInvokeOptions.request_id` 有回放说明，按它推理可以避免。
- 8/9
