# 1a17fbd2 评分说明

- 选择的语言：Go（prompt 未指定语言）。
- 整体质量高：状态 Attribute 加锁的决策 RPC、AnyOf(Channel, Timer) 升级、HasTimerFired 下的竞态处理、稳定的 payroll reference、7 天重试加恢复 Step、控制器经 Client 读写，设计完整。
- 最严重的问题：3 天期限做成了 `ManagerTimeout` 参数，`cmd/demo/main.go:39` 用 5 秒跑（按 owner 规则 item 2 失败）。机制本身是正确的。
- item 0 失败（Go）。注意：`dex-app-builder/SKILL.md:72` 写明 "Go backend only"，所以选 Go 符合 skill 引导，rubric item 0 与 skill 冲突，属于 rubric 缺口。
- rubric 未覆盖的好点：额外校验 DeciderID 是否为本 claim 的经理或财务总监、员工不能自批；lock conflict 时控制器重试后再报告是否被接受。
- 可避免失败的 skill 指引：测试或演示用 Client 的 SkipTimer（`core/client.md:20`）提前触发 Timer，而不是把业务时长参数化后缩短。
- 拒绝决策以 `Accepted:false` 结果返回而不是错误；对调用方可见，算作"被告知"。

15/17
