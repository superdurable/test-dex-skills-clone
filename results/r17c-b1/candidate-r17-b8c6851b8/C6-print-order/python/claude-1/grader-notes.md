# C6-print-order / c2cd69c5 评分笔记

- 整体质量：设计正确且简洁。`StartRendering` 用 Join `fork` 每张照片一个 `RenderPhoto` 分支，`end_branch` 上报结果，`PackOrder` 用 `for_all_branches` 等全部分支后汇总并 `graceful_complete`。`RenderPhoto` 的 method timeout 5m30s、heartbeat timeout 6m 覆盖 5 分钟的静默调用，retry 总时长 1h；SDK API 与 `dex-python-sdk` 1.45.18 源码一致。
- 服务日志：两次 503 只重试了对应的 P-2、P-4，其他照片没有重新渲染；没有 key 被多次 applied，也没有一个 key 带多个 reference，与代码一致。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（7 个 error）。三个 Step 都缺 `# dex:group` 和 `# dex:explanation` 指令（FDG 2.0 要求）；`fork` 的分支 builder 是 `execute` 里的嵌套函数返回的 lambda（`flow.py:69-76`），analyzer 报 `dynamic_step_target`，`RenderPhoto` 在图里不可达。运行时不受影响，但 Dex Web Definition 无法展示这个 Flow。
- rubric 没覆盖的问题：(1) 某张照片 1h 重试耗尽后 Step 失败、run 失败，但 `order-status` 仍是 `rendering`，controller 只读 Attribute 不 describe run，店员会看到失败的订单“还在渲染”；没有失败路由。(2) httpx 的 read timeout 正好 300s，与“5 分钟内返回”的上限重合，接近 5 分钟的正常渲染可能在客户端超时后重试（服务按 order_number+photo_id 去重，影响是浪费一次渲染）。(3) Flow 6h 软超时 + FAIL 策略合理，但未说明。
- rubric 没覆盖的优点：start 带稳定的 `request_id` 和 `ignore_already_started`，重复提交幂等；同步 Python 调用给了客户端 timeout（rubric 推荐项）。
- 可避免失败的 skill 指引：按 skills 中 FDG 2.0 的要求给每个 Step 写一条 `dex:group` 和一条 `dex:explanation`，并按 Join 模式把分支 builder 写成直接返回 `StepMovement.of` 的 lambda 或模块级函数，再用 `dexcli visualize` 自检，就能通过 visualize；按状态读取的指引用 describe 读 run 状态（或在失败路由里写状态），就能正确显示失败订单。

11/11
