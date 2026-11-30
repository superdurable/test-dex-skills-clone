# 73675a44 / C5-supplier-confirmation 评分说明

- 总体质量高：Java 实现编译通过、`dexcli visualize` 通过（3 条 warning/info 都无害：`PoRequest` 在另一个文件；锁内 `new PoRequest` 不是 I/O）。`AwaitAnswer` 用一个 `AnyOf` 等确认、拒绝、买方取消和 48h Timer，确认分支进 `HandOffToFulfilment` 调用真实的 fulfilment 服务。
- 设计比参考答案多了一层 reply window：三个 RPC 都是 transactional，和 `AwaitAnswer` Execute 共用 `window-closed` 锁；Timer 胜出但锁内看到已接受的回复时，关窗后进 `lateCheck` 轮只接已接受的回复。这和 skill `control-structures.md` 里的"Timer 不是截止点，加锁成功关窗才是"一致，也对应 SKILL.md 里"Timer 胜出后、Execute 拿锁前提交的回复"那条规则。
- 确认优先：靠 `AnyOf` 声明顺序和 Execute 先检查 `confirmations`，属于 rubric 第 4 项定义 (b)。RPC 不关窗，所以同一窗口可以接受多个回复，由 Execute 排序。这是可接受的组合。
- 第 2 项：Execute 先检查 Channel 结果再检查 `hasTimerFired()`，和 rubric 写的顺序相反。但 `AnyOf` 只选中一个 Condition，Timer 胜出时没有 Channel 被消费，所以两种顺序结果等价，判通过。
- 没有严重的 Dex 规则违规。小问题：
  - `decline` 在等待判定之后、Execute 拿锁之前被接受时，RPC 回 `received=true`，但这个回复不会影响结果（结果已由等待判定的 Condition 决定），给调用方的语义有点误导。
  - `AwaitAnswer` 的 Execute 重试上限是 5 次，没有失败路由。用尽后 Flow 失败，窗口不关。Execute 是纯逻辑，风险低。
  - `PO_SUPPLIER_WINDOW_SECONDS` 只在测试时改 Timer 时长，不读时钟，结果等价，记录在此。
- 服务日志：`hand_over` 调了 4 次，每个 PO 只调一次，没有重复生效，也没有多个 reference。
- rubric 没覆盖的：`HandOffToFulfilment` 用默认重试且没有失败路由，服务一直失败时没有业务结局；controller 用 `skipTimer` 提供测试用的 expire 接口，这是好的做法。
- 没有失败项，所以不需要对应的 skill 指引。
- 13/13
