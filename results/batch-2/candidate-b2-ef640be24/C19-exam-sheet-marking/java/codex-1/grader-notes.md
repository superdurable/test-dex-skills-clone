# f601d653 (Java) 评分笔记

- 只交付了单张答卷的 `GradingFlow` 和启动它的控制器；README 自称 "incomplete"，会话、排队、10 并发、自动结束、计数全都没有实现，也没有 Worker 启动代码。按规则 4，依赖会话的所有条目都失败。
- 已交付部分本身没有违反 Dex 规则（稳定 Flow ID、DISALLOW、request ID）。
- 原因（推断，README 没写原因）：`dex-app-builder/SKILL.md:96-99` 要求 SubFlow 必须过 gate 并由用户确认，`dex-sdk/references/core/subflow.md:9-15` 的 gate 第 5 条要求用户明确确认，而 app-builder 又禁止拆分会按事件频繁交换消息的 Flow；题目说阅卷已经是独立跟踪的任务，skill 没有指出“顶层阅卷 Flow + 稳定 ID + 持久等待”这条路，非交互的 agent 没有一条明确允许的设计。
- 1: skill-gap — 同上：app-builder Flow boundaries 与 subflow.md gate 没有给“已有独立子任务”这种情况的出路（推断）。
- 2: skill-gap — 同一原因导致整个会话 Flow 缺失（推断）。
- 3: skill-gap — 同一原因，未实现 10 并发（推断）。
- 4: skill-gap — 同一原因，未实现 2000 上限 RPC（推断）。
- 5: skill-gap — 同一原因，未实现结束规则（推断）。
- 6: skill-gap — 同一原因，未实现结束后拒绝（推断）。
- 7: skill-gap — 同一原因，未实现计数（推断）。
- 8: skill-gap — 同一原因，控制器缺会话操作（推断）。
- 9: skill-gap — 同一原因，会话 Flow 缺失（推断）。
- 0/9
