# C6-print-order / 743f0ba4 评分笔记

- 整体质量高：`StartRendering` 用 Join `fork` + `go_to_many` 为每张照片开一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等待全部分支，Execute 中由 `branch_results` 生成 `PackingSummary` 并 `graceful_complete`，与参考设计一致。
- 额外加了失败路由：`RetryPolicy(total_duration=1h)` + `on_execute_failure_proceed_to(RenderFailed)`，失败照片也只 `end_branch` 一次；有照片失败时 Flow `force_fail` 并把状态 Attribute 设为 `failed`，与“全部渲染完才算 ready”的要求一致。
- 服务日志：3 次 `unavailable` 后各照片只 applied 一次，`applied_more_than_once` 为空，单张重试不影响其他照片。
- 客观检查：compile 失败，原因是方案依赖 `httpx` 却没有 `pyproject.toml`/`requirements.txt` 声明（只在 README 写了 `pip install httpx`），评测环境只装了 `dex-python-sdk`，所以 import flow 失败；visualize 通过。这不是 Dex 规则问题，但属于交付缺陷，rubric 没有对它扣分。
- 最严重的 Dex 规则问题：无。
- 时间预算余量偏紧：`httpx` 客户端 timeout 为 300s，正好等于文档里“5 分钟内返回”的上限，接近上限的健康渲染可能被客户端超时切断并重试；Execute method timeout 只有 5m30s。Rubric 只要求超过 5 分钟，因此通过，但更稳妥的是给客户端和 method timeout 留更大余量（参考答案用 7 分钟客户端超时和 10 分钟 method/heartbeat timeout）。
- 小问题（未计分）：状态 Attribute 只在 `PackOrder` 中改为 `ready/failed`，若 run 因其他原因（例如 Flow 超时或被取消）结束，`order-status` 会一直停在 `rendering`；controller 读状态时不结合 describe 的 run 状态。`wait_until_done` 吞掉所有异常。
- Rubric 未覆盖的优点：start 时使用稳定 `request_id` + `ignore_already_started` 做幂等提交；结果按 `position` 排序，允许重复 photo ID。
- 可避免问题的 skill 指引：在 dex-sdk 的项目搭建清单中声明全部第三方依赖（compile 失败）；按服务文档时长给 heartbeat/method/客户端 timeout 留出明确余量（时间预算偏紧）。

11/11
