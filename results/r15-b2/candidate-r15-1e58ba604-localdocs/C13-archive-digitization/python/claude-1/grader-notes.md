# 8d139c52 / C13-archive-digitization 评分笔记

- 整体质量：设计正确且简洁。StartDigitization 用 `go_to_many` 启动 OCR 和 color 两条独立链；每次 Execute 只处理一个 box，进度用 Attribute 随结果提交；暂停是 WaitFor 里的 durable Timer，并和 per-kind stop Channel 做 `any_of`；stop RPC 写入 `stop-requested` Attribute，下一个 box 的 Execute 在调用服务前检查它；两条链都以 `graceful_complete` 结束。services log 显示调用之间约 60 秒的暂停，没有重复 apply。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，有 9 个 error。原因是 Step 通过 `_BoxStep` / `_FailStep` 基类子类化（`step_inheritance_unsupported`、`dynamic_class`），`go_to(type(self), ...)` 和 `StepMovement.of(OcrBox, ...)` 的目标 analyzer 解析不了（`unknown_step_target`），而且 Step 缺少 `dex:group` / `dex:explanation`。skill（dex-app-builder SKILL.md 第 495 行、fdg-authoring.md 第 98 行、python.md 的 Dex Web metadata）要求组合 Step 而不是子类化、为每个 Step 写指令、交付前修掉所有 visualize error。按这些做就能避免。
- rubric 没覆盖的点：visualize 失败不扣 rubric 分，但会让 Dex Web 画不出 Flow 图。`box-count` Attribute 已声明但从未写入（unused_resource warning）。`collection_id`、`kind` 和 box 组成的 reference 跟 Flow ID 一一对应，可以接受。失败分支 `on_execute_failure_proceed_to(OcrFailed)` 在 24 小时重试后把该 kind 标成 failed，是合理的补充。
- item 11 备注：同步 `urllib` 收不到取消信号，但已经设了 45 分钟的 client timeout，满足推荐做法。
- controller 的 `flow_status` 用 `hasattr` 兜底，写法粗糙，但不影响评分。

rubric_passed/rubric_total = 11/11
