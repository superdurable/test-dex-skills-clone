# 4941dc9b grader notes (C13, Python)

- 整体：结构正确且精简。Join fork 两条 lane，每 lane 是 AdmitX（与 stop RPC 共用 `stop-requested` lock 的准入 Step）-> 处理一个 box -> PauseX（WaitFor Timer 1 分钟，或 stop Channel 唤醒）。停止边界比 reference 更强。
- 最严重问题：box Step 没有设置时间预算。默认 heartbeat timeout 是 1 分钟（dex-python-sdk 1.45.17 `step.py` StepOptions 文档："None or zero uses one minute"）。真实 OCR/调色调用 5-20 分钟不出声，每次 attempt 都会被超时、重试，box 被切成半截，永远完不成。README 明确写了 "For production calls, configure ... heartbeat ..." 但交付代码没做。
- 第 5 项 fail 的原因：业务要求"做完正在处理的 box"，在默认 timeout 下无法满足。
- rubric 遗漏：rubric 没有单独评 long-running Step 的 timeout；本次按 rule 5 归入第 5 项，三种语言一致执行。
- Item 5 cause: agent-slip — SKILLS_DIR/dex-app-builder/SKILL.md:251 "Long-running Steps set their time budget ... set the heartbeat timeout to at least that call's method timeout"，以及 references/python/primitives.md:275-279 已写明；agent 读到了（README 提到）却推给"生产"。
- 其它：Lane 从 1 开始编号，boxes=0 会无限循环，但 controller 限制 1..2000。

rubric_passed/rubric_total: 9/10
