# C20-travel-assistant / 50366932 评分说明

- 整体质量高：基于已发布的 dex-agents 0.6.17（requirements.txt 固定版本）构建，打开 compaction 并设置 `retained_message_limit=None` 保留全部消息，历史分页只读 index + 相关 chunk + window 条目（controller.py:88-130）。
- 卡片工具用 `IDEMPOTENT_WRITE` + `requires_approval=True`，参考号由 `context.idempotency_key` 派生，跨会话唯一、重试不变；超时后按参考号查询，attempt 用尽时库记录 `OUTCOME_UNKNOWN`。卡片工具不用 tool task，`cancel_turn` 不会取消已开始的 `CallTool`。
- 最严重的问题：重载读取（controller.py:65-86 `state()`）不返回排队中的用户消息，也没调用库的 `get_agent_snapshot`；员工在助手工作时发出的消息在重载后从屏幕上消失。skill `dex-app-builder/references/core/patterns.md:1128` 要求快照一起返回 history 和 queued 消息，照做即可避免（第 8 项失败）。
- rubric 未覆盖的优点：fake 账本按参考号去重、校验参考号属于同一会话、取消操作用 `BEGIN IMMEDIATE` 防并发重复退款；`history` 处理 window 滚入 chunk 的竞态（重试 5 次）。
- rubric 未覆盖的不足：`dex-dev.yaml` 把 `maxFlowStateBytes` 放大到 512 MiB 来容纳不删除的历史，属于部署层面的取舍；卡片工具里的 `asyncio.sleep(0.75)` 是演示用延迟；工作区留有 `.verify/` 运行产物（已 gitignore）。
- 选 `IDEMPOTENT_WRITE` 而不是参考答案提到的单次尝试工具：重试复用同一参考号，满足第 5 项"retries that reuse that reference"的同等保证，判通过。
- `dexcli visualize` 因无本地 Flow 文件被跳过，本 case 不计分；compile 通过。

rubric_passed/rubric_total: 9/10
