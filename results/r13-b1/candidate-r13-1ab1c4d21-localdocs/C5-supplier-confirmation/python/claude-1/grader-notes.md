# 73e17d13 / C5-supplier-confirmation 评分说明

- 总体质量高：单个等待 Step 用 AnyOf(确认, 拒绝, 买方取消, 48h Timer)，Execute 先查 `has_timer_fired`，持久结果写入 `OUTCOME` Attribute 并作为完成输出；履约调用在确认分支的 Execute 中，只传采购单号，带重试预算和失败路由；controller 覆盖 start/confirm/decline/cancel/state，关闭后的调用有处理。compile 和 visualize 均通过，services-log 显示 hand_over 只应用一次。
- 最严重的 Dex 规则问题（rubric 未扣分）：回复 RPC 在锁内只检查窗口、不关窗（`po/flow.py:168-175`）。skill「Close a reply window with an Attribute lock」要求每个能决定结果的 RPC 都检查并关闭同一窗口，否则调用方会被告知 accepted 但回复从未生效：例如拒绝先提交并赢得等待后，确认在 Execute 拿锁之前到达会返回 accepted=True 却被忽略；并发 confirm/decline 两者都返回 accepted。README 声称"caller is told accepted only if it counts"与代码不符。
- 确认优先按定义 (b) 成立（声明顺序 + Timer 分支先查确认），所以第 4 项通过；但这是 (a)/(b) 的混合：Timer 分支用 `size` 接收 Timer 胜出后、关窗前到达的回复，这一边界与 skill 的窗口模式一致，判为通过。
- 小问题：Timer 分支接收已收下的回复时丢掉了 note（`Decision(CONFIRMED, "", ...)`，`po/flow.py:83-87`）；履约服务 URL 放进 Flow 输入，部署地址变化时旧运行仍用旧地址。
- rubric 未覆盖：RPC 的 accepted 返回值是否真实；Timer 分支是否保留回复内容。
- 若遵循 skill「Decision with Deadline」伪代码中 RPC 的 `OfferResponseWindowClosed.set(true)`（第一份回复关窗），即可消除上述 accepted 失真。

13/13
