# 74107b2f / C20-travel-assistant 评分备注

- 总体质量高：手写单一顺序 turn loop，`turn-state` 统一用 `TURN_LOCK` 保护，Stop、审批、写工具、结果记录之间的竞态都用 turn id + `stop_requested` 判断，scenarios.py 覆盖了排队顺序、Stop、审批 reload、超时后同 reference 重试和分页历史。
- 卡片写操作放在独立的 `ExecuteWriteTool` Step，reference 为 `<flow_id>:<call_id>`，重试复用 reference，重试用尽后 `RecoverWriteTool` 按 reference 查询并读取 `attempt_progress`，设计正确。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`ModelCall`（flow.py:110-114，3 次重试）、`ReadTool`（flow.py:184-186）和 `CompactContext`（flow.py:312，默认重试）都没有 Execute failure 路由；按 step.md 的规则，重试用尽默认使整个 Flow 失败，一次模型或搜索服务长时间故障就会终止一个要持续多年的员工会话。应像写工具一样用 `on_execute_failure_proceed_to` 路由到记录失败并结束本 turn 的 Step。
- 次要问题：`ModelCall` 设了 2 分钟 `heartbeat_timeout` 却从不上报 heartbeat，真实长回答可能被误判超时；ModelCall 重试会把重复文本写进 Stream（rubric 不计分）。
- 次要问题：`current` chunk 恰好满 50 条归档后为空，`screen()` 的最新页会是空页（需要再翻一页），UI 体验欠佳但历史不丢。
- 次要问题：`dexcli visualize` 报 `turn-state` 未声明 `writes_require_lock`；实际所有写都持有 `TURN_LOCK`，加上声明即可消除。
- README 说明 run history 随 turn 增长、未实现 rollover，属于坦诚标注的范围外内容。
- rubric 漏判：没有检查长期 Flow 中可失败 Step 的失败路由（skills `dex-app-builder/references/core/step.md` 第 176-177 行的 exhausted-retry 规则）；遵循该规则即可避免上面的主要问题。

10/10
