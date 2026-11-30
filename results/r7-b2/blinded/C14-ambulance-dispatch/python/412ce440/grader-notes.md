# C14-ambulance-dispatch / 412ce440 评分笔记

- 整体：设计正确且完整。定位用 Join `found-locations` 的 `for_first_branch` + join Step 的 sibling cancel（skill 明确允许 "a Join for the first k of n"），三个 provider 各自一个 Step type（rubric 列为可接受方案）；派车用 `for_branches(round, 2)` + 同一决策中取消 `RequestStationCrew`；dispatch reference 为 `incident:station:crew`，跨重试稳定。5 个集成测试在 `dexcli dev` 上都跑过（含 dispatch 超时后重试只派一次）。
- 取消信号：Python async execute 被取消时 SDK 会取消其 task（`context.py` 的 `is_cancellation_requested` 文档说明 async handler 由 task 取消），`_geocode` 和 `request_crew` 都是 async，满足 rubric 的 "SDK equivalent"。
- 客观检查 compile=fail：`pyproject.toml` 只有 `[tool.pytest]`，没有 `[project]` 依赖，SDK 只写在 `requirements.txt`；harness 优先按 pyproject 安装，因而没有装上 `dex`，导致 `import dispatch.flow` 失败（推断）。这是打包问题，不是 Dex 规则问题；所用 API 在 dex-python-sdk 1.45.17 中都存在，visualize 无诊断。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖（偏负面）：设计偏重，15 个 Step type，另加 `geocoder-gave-up`、`station-settled`、`withdrawals-settled` 三个内部 Channel 和第二个 Join `closing-results`，以及对未选中站点的显式 `WithdrawStationRequest` 调用（取消已足够，属额外的外部调用）；提示说站点从不拒绝，`for_n(5)` 兜底分支并非必需。
- rubric 未覆盖（偏正面）：所有失败路线都有归宿（dispatch/withdraw 失败记录到 `crew-status`），Request ID 用编号+地址哈希并 `DISALLOW`，同编号不同地址报冲突；每个外部调用都有自己的 `asyncio.timeout`，且短于 method timeout。
- 可避免 compile 失败的指导：在 `pyproject.toml` 的 `[project].dependencies` 中声明 `dex-python-sdk`（与 requirements.txt 保持一致），属于项目打包而非 skill 规则。
- 结果：10/10
