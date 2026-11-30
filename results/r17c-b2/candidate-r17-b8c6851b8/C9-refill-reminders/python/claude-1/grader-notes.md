# 11bf14a9 C9-refill-reminders 评分笔记

- 整体质量：中上。一个 Flow 一张处方，`Schedule`（Execute 中解析时间）-> `Decide`（AnyOf(STOP_SIGNAL, Timer)，Execute 持 `stop-reason` 锁判定）-> `SendReminder`（无锁 Step 调 SMS，reference 为 `<flowId>:reminder:<n>`）。服务日志显示超时后重发被网关去重，无重复发送。
- 最严重的问题（第 1 项）：`Decide.wait_for`（flow.py:96-98）按 `first_due + 3d*n - datetime.now()` 绝对排程、下限 1 s，会补发错过的提醒。录入的有效时间早于现在超过 3 天，或 Worker 停机超过 3 天，患者会在几秒内连收多条提醒，违背"每 3 天一条"。SKILL.md Timers 一节要求每个下一次发生都是新的相对 Timer。
- 第 2 项：Flow 内锁设计正确（Decide 锁内无外部调用，发送在无锁 Step）；但 controller `_ending`（controller.py:64-68）不处理 `RpcLockConflictError`，Decide 从交给 Worker 到提交（含重试）期间持锁，被拒的 STOP 或续药不重试即丢失，而题意不允许拒绝。
- 时间计算用 Worker 时钟而非 Context 的 first-attempt 时间；目标仍是解析出的时刻，本身不违规。
- rubric 未覆盖的问题：Flow 文件缺少 `dex:group` / `dex:explanation` 指令，`dexcli visualize` 6 个 error（objective visualize=fail）；未设 Flow ID reuse 策略，同一处方重启后 reference 与旧 run 冲突，新提醒会被网关丢弃。
- rubric 未覆盖的好处：单 Channel 带 reason payload（允许的替代），RPC 首个结束原因优先且幂等；Decide 只在 `has_timer_fired()` 时发送。
- 可避免失败的 skill 指导：第 1 项见 SKILL.md Timers（"each next occurrence becomes a new relative Timer"）和 `references/core/patterns/polling-and-timers.md` Reminder 模式；第 2 项见 `references/python/error-handling.md` 的 `RpcLockConflictError`（"retry the call with bounded backoff"）和 SKILL.md 锁一节"retry with the same request ID and backoff, or report busy"；FDG 指令见 `references/fdg-authoring.md`。
7/9
