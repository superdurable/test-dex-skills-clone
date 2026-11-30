# C17-survey-fieldwork / 1427c1bf 评分笔记

- 总体质量：设计正确且简洁。`FieldworkFlow` 是顶层 Flow，Flow ID 就是 fieldwork number。准入用一个由完整请求派生的 Request ID 做幂等 start，遇到 `FlowAlreadyStartedError` 时只有持久化的 `REQUEST` Attribute 相同才认领，否则记为 not admitted。study 按 Timer 用 `describe_flow` 加 `get_attributes` 对账，所以 team 的 `StopFlow`、超时和失败都会被看到。quick 的阈值是 `min(ceil(n/2), admitted)`。stop 走子 Flow 的 RPC，再由 `StopAtPanel` 调用 panel stop。
- 没有发现严重的 Dex 规则违反。WaitFor 只等 Channel 或 Timer；所有 panel 调用和 Client 调用都在 Execute 里；没有用锁；Attribute 和 Channel 都已在 persistence schema 中声明。
- 次要问题（rubric 未覆盖）：
  - `POLL_SECONDS` 默认 10 秒。fieldwork 要跑几天到几周，每个 fieldwork 和 study 都会循环很多次 Step，history 会膨胀。study 每轮还要对最多 500 个 fieldwork 各做一次 describe 和 attribute 读取。参考方案用 6 小时的 Timer。
  - `fieldwork_number_for` 用 `FW-{study}-{panel}` 拼接，没有长度前缀。(`A-B`, `C`) 和 (`A`, `B-C`) 会撞号；撞号后因为 panel_id 不同，会被误判为 not admitted。
  - panel 报失败时，fieldwork Flow 是 graceful complete，outcome 记为 `failed`，而不是让 Flow 本身失败。这符合业务要求，但 team 在 Dex 里看到的 Flow 状态是 completed。
  - `StartFieldworks` 在一个 Step 里 gather 最多 500 个 start。这样做是幂等的，但单次 Step 很重，失败时要整体重试。
  - stop RPC 的 Request ID `stop:{number}` 在所有调用方之间共用。在同一个 run 内，后来的 stop 可能被去重，但结果仍然正确。
- 跟随的 skill 指导：child job 有自己的业务标识时用顶层 Flow（`flow.md#child-jobs-with-their-own-identity`），并用对账读取处理不上报的终止状态。没有失分项。
- rubric_passed/rubric_total: 9/9
