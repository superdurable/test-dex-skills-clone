# 1dec371b C7-adoption-withdrawal 评分笔记

- 整体质量高：编译与 `dexcli visualize` 通过；`HomeVisitFlow` 是独立的顶层 Flow，booking reference 用 run ID 保持重试稳定，durable Timer 轮询，21 天 Flow timeout 并在超时时取消服务预约；撤回时通过 visit Flow 的 `stopVisit` RPC 取消服务预约（含未确认预约的补偿），并在服务确认后才关闭申请。
- 设计没用 Channel，而是 RPC + Attribute lock + Step movement/`withCancelingSteps`，这是 Dex 认可的原语，按等价机制判 item 3、4、7 通过。
- 最严重问题（item 5）：counselor 的决定被 `submitDecision` 回复 ACCEPTED 后，`SettleApplication` 还有 1 秒 Timer 窗口，期间 `withdraw` 仍被接受并覆盖决定。这既不是 commit 顺序定义，也不是同一次观察定义；窗口接受了两个请求，违反"决定之后撤回不改变结果"。
- 若遵循 skill `control-structures.md` 的 "Close a reply window with an Attribute lock"（第一个被接受的请求关闭窗口，后来的请求被拒），就不会出这个问题。
- rubric 未覆盖的好处：处理了启动 visit 时已有同号 Flow 的冲突、Launch 期间撤回的对账、staff 停止或重试 visit 的入口、服务确认取消后才记录 stoppedVisitNumber。
- rubric 未覆盖的风险：申请撤回只停止它记录的那个 visit run；staff 以新 run 重试同一 visit number 后，撤回不会停止新 run（README 有说明）。
- services log 中同一 partner visit number 两次 applied 是取消后的 staff retry，使用新 reference，符合服务规则。

rubric_passed/rubric_total: 13/14
