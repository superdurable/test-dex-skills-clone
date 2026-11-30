# cee46ef6 评分笔记（TypeScript）

- 总体：代码很简（126 行），主路径正确：GoToMany 防漂移，人工决策在 state 锁下用 pending 列表认领。但 README 自称未验证，`dexcli visualize` 报 3 个错误（parking.ts:109 dynamic_step_target，Done 无注册实例）。
- 最严重问题：末次 skip 的处理（parking.ts:37-38）。仍有待决失败时，最后一次被跳过后会进入 Schedule(total+1)，6 小时后再 Book 一个不存在的导出，计数也会错乱。
- 第二个问题：Book 没有设置 heartbeatTimeoutMs 和 totalDurationMs（:51）。静默 2 小时的导出在 1 分钟心跳超时就失败，三次尝试也装不进 4 小时默认预算。
- 其他：所有状态放在一个 JSON Attribute 中，failures 用 Record；visualize 失败可能与私有字段名 `done` 有关，未核实，不计入 rubric。
- 失败项原因分类：
  - #4 `agent-slip`：dex-sdk/references/core/patterns.md:319 Cron 骨架写明"if SkipNext consumed: next occurrence without running (gracefulComplete if it was the last)"，agent 改成计数判断后漏掉了"末次不再调度"。
  - #6 `skill-gap`（total duration）：core/step.md:154 只说 "its default is long"，有误导，也没要求预算覆盖 3×方法超时。另有心跳部分属 `agent-slip`：core/step.md:165 明确要求把静默调用的心跳超时提高到方法超时。

rubric_passed/rubric_total = 10/12
