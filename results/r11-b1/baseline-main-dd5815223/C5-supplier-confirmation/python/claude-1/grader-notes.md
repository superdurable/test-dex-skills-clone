# 10ac5972 / C5-supplier-confirmation 评分说明

- 总体：质量较高、代码紧凑。采用 item 1 变体：三个 RPC 在 `OUTCOME` 锁下只在未定时记录结果并发布 `WAKE`，`AwaitSupplierAnswer` 的 Execute 持同一把锁，按定义 (a)（server commit order）保证先提交者胜，README 明确说明了这个选择。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`purchase_order_flow.py:69-77` 的 Execute 没有调用 `context.has_timer_fired()`，而是用"`OUTCOME` 未设置"推断 Timer 已触发。由于 `WAKE` 只与 `OUTCOME` 同一提交发布，当前行为碰巧正确，但这正是 rubric item 2 和 skill 明确禁止的推断方式（item 2 fail）。
- skill 依据：`dex-app-builder/SKILL.md` 第 270-271 行和 `references/core/patterns.md` "Close a reply window with an Attribute lock" 的规则写明："Execute still checks which Condition fired; it never infers the Timer from an open window or an unset outcome."，照做就能避免这一失败。
- rubric 未覆盖的问题：加锁的 Execute 没有设置明确的短 retry budget（patterns.md 要求显式的 total retry duration、最大次数和单次超时），默认预算较长，重试期间所有回复都会遇到 lock conflict。
- rubric 未覆盖的问题：controller 没有处理 RPC 的 lock conflict（skill 要求调用方有界退避重试），也没有 reply 幂等 ID；`expire` 用 `skip_timer` 作为测试辅助，可以接受。
- rubric 未覆盖的优点：RPC 返回 `RpcAck(accepted, outcome)`，晚到的调用会得到真实答复（已有结果），Flow 关闭后 controller 读取保留的 Attribute，不会崩溃；fulfilment 引用 `FUL-<po_id>` 在重试间保持稳定。
- 没有 pyproject/requirements 锁定 SDK 版本，只在 README 写了 1.45.17（不计分）。

rubric_passed/rubric_total: 12/13
