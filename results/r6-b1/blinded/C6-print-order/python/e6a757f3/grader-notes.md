# C6-print-order / e6a757f3 评分笔记

- 总体：质量高。采用 Join fork + `go_to_many` + `end_branch` + `for_all_branches`，与参考设计一致；compile 和 `dexcli visualize` 均通过；`.test-result.json` 显示 200 张照片的订单跑到 `ready`。
- 加分点（rubric 未覆盖）：`on_execute_failure_proceed_to(RecordRenderFailure)` 让重试耗尽的照片也 `end_branch`，订单不会永远卡住；start 时用 `StartFlowOptions.with_attribute` 原子写入 `rendering`；`request_id` 做幂等启动；`RenderWork` 带 `index`，重复 photo ID 也各算一次。
- 最严重的 Dex 规则问题（不影响评分）：`RenderPhoto.execute` 是 `async def`，却直接调用同步的 `render_photo`（photo_order.py:77-78）。fake 立即返回所以无害，但换成真实的"每张几分钟"的同步调用后会阻塞 AsyncWorker 的事件循环，同一 Worker 上的渲染变成串行，违背"同时渲染"。遵循 `references/python/python.md` 第 69 行（async handler 不做阻塞调用，用 async I/O 或 `asyncio.to_thread`），或干脆用同步 Step + `Worker`，即可避免。
- 次要：`execute` 用 `# type: ignore[override]` 压掉类型签名不一致；Join 字段名 `completed` 不够精确（Join 名 `photos-rendered` 是领域名）；Flow ID 用 sha256 哈希，员工无法从 ID 直接认出订单号。
- 范围外扩展：重试耗尽后订单状态为 `failed` 且无 packing summary，超出 prompt 的 rendering/ready 两态，但 README 已说明，属合理决策。
- rubric 遗漏：未检查 async handler 中的阻塞调用；未奖励重试耗尽后的 fallback 分支收尾。

11/11
