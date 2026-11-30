# 4eb51e9d grader notes (C13, Rust)

- 整体：结构正确。两条 lane 并行，ClaimX 准入 Step 与 stop RPC 共用 `stop-requested` lock（比 reference 更强的停止边界），box Step 处理一个 box 后进 PauseX（Timer 60s 或 stop Channel 唤醒）。两边都 graceful_complete。
- 最严重问题：box Step 没有设置时间预算。dex-sdk 1.45.8 `step_options.rs:168` 说明默认 heartbeat 为一分钟，"Raise this limit when healthy work can remain silent for more than a minute"。真实 5-20 分钟的静默调用每次都会被超时并重试，box 被切成半截、永远完不成。README 承认 "A real integration must also ... configure timeouts/heartbeats for the 20-minute maximum" 却没在代码里做。
- 第 5 项 fail 的原因如上；三种语言按同一标准处理。
- Item 5 cause: agent-slip — SKILLS_DIR/dex-app-builder/SKILL.md:251 "Long-running Steps set their time budget"，references/core/step.md:144-155 Time bounds 已写明。
- 其它小问题：服务返回 false 时 force_fail 整个 run（未评分）；reference key 含 run_id，同一 run 内稳定，可接受。
- rubric 遗漏：未单独评 long-running Step timeout。

rubric_passed/rubric_total: 9/10
