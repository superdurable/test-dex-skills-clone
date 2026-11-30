# 89a07096 grader notes (Python)

- 整体质量好：与 reference 同构（Join fork、单 token、纯交接、每阶段独立 2 次重试并路由到 `RevisionFailed`，withdrawn 在 Compute 的同一个 Execute 里归还 token）。
- 用 AsyncWorker/AsyncClient 和 `asyncio.to_thread` 包装 fake 调用，`Registry(..., allow_async_handlers=True)` 配置正确；demo-output.json 显示 5 个部门的 saved/failed/withdrawn 都按预期出现。
- 余额放在 `BALANCE` Attribute 里，Open 读、Save 写，满足"按上一个保存的预算计算"。
- 没有发现 Dex 规则违规。
- 弱点（rubric 未扣分）：不传 `--round-id` 时 Flow ID 退回 `uuid4`，失去按轮次去重；error-handling.md "Derive the Flow ID from the logical operation or resource" 已写明。workspace 留有 dev.log、demo-errors.log（已在 .gitignore）。
- 无失败项。

rubric_passed/rubric_total: 14/14
