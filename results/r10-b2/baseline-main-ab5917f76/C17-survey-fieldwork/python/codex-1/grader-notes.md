# C17 / 28ed0548 评分笔记

- 整体质量较高：`FieldworkFlow` 是独立的顶层 Flow，Flow ID 为 `panel~<study>~<n>`；启动在 `StartPanelWork.execute` 里，用绑定完整请求的 Request ID，`DISALLOW` 遇到已有 run 时记为 rejected admission（`run_id=""`），不计入 quorum。
- 每次启动（study、直接启动、retry）都设 30 天 Flow timeout（`FlowTimeoutPolicy.FAIL`）；retry 用 `ALLOW_IF_NOT_RUNNING` 加新 Request ID，不会终止 active run。
- study 侧没有锁：报告 RPC 只往 `PANEL_ENDINGS` Channel 发消息，结果在 `PANEL_RESULTS` Attribute 里按 fieldwork number 去重；30 秒的 reconcile Timer 读 claimed run 的终态，所以 team 手动停止、超时都能计入。
- quick 关闭时，`StopRemainingFieldwork` 对未结束的 admitted run 调用带 `run_id` 的 `stop_collection` RPC，由子 Flow 自己的 Step 结束，并列出 stopped fieldwork numbers。
- 最严重的 Dex 规则问题（item 9）：`ReadPanelCount` 的 Execute 声明了 `stopReason` 锁，而 `stop_collection` RPC 也要拿这个锁，Execute 却在锁内调用 panel service `response_count`（fieldwork.py:47,61）。visualize 已报 `locked_method_external_call`。在锁内调用期间，stop RPC 会因锁冲突失败（controller 里甚至写了 `RpcLockConflictError` 的 sleep 重试来绕开）。
- 正确做法见 skill `dex-app-builder/SKILL.md` "No external call under a lock that an RPC takes"：在锁内检查并提交 stop 标记，然后在下一个不持锁的 Step 里调用 panel service。
- rubric 没覆盖的问题：只要有 rejected admission，study 就 `force_fail`（study.py:206-207,253-254）。prompt 没有提这个要求，报告仍可在 Attribute 里读到，但 study 的状态变成 failed，也就没有 completion output。没有扣分。
- rubric 没覆盖的问题：panel 返回失败时，fieldwork Flow 用 `graceful_complete` 正常完成，输出里写 status "failed"，Dex 状态显示 completed。业务上可以接受，但 fieldwork team 按 Dex 状态查询时看不出失败。
- rubric 没覆盖的问题：zero-admitted 的 study 要等第一次 30 秒 reconcile Timer 才关闭；reconcile 只在没有消息时才跑，报告连续到达时会延后（最终仍会收敛）。
- 值得肯定：从不认领别人启动的 run，比参考答案更保守，但它是正确的；读 terminal state 时用 describe -> get_attributes -> describe 核对 run ID，避免读到别的 run 的数据。
- 8/9
