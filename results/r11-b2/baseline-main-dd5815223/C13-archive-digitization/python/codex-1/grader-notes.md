# C13 dcd398ab 评分备注

- 整体质量高：每个 kind 拆成 Admit（短、加锁、无外部调用）+ 处理 box 两个 Step，GoToMany 同时启动两个分支和一个 Join Step（FINISHED_BRANCHES.for_n(2)），分支用 dead_end 结束，Join 后 graceful_complete。
- 停止边界比 rubric 要求更强：request_stop RPC 与 AdmitOcrBox/AdmitColorBox 共享 OCR/COLOR 锁，符合 SKILL.md "No external call under a lock that an RPC takes" 和"决策提交前检查 stop"的模式；停止 Channel 还能提前唤醒 1 分钟冷却。
- 进度与 box 序号随 Step 输入和 Progress Attribute 在同一提交里推进；服务引用为 `flow_id/kind/box`，满足重启不重复。
- 时间预算正确：heartbeat_timeout 23 分钟、method timeout 25 分钟，默认重试策略；服务是 async 调用，可接收取消。
- 未发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：RecognizeBox/CorrectBoxColor 写 OCR/COLOR 时不持锁，但与 Admit 在同一分支内串行，RPC 只读这两个 Attribute，不构成竞态；controller 的 stop 用固定 request_id "request-digitization-stop"、start 用 `digitize-{box_count}`，可读性一般但不影响正确性。
- Admission Step 的锁冲突重试只有约 3 秒退避，Admit 本身很短，实际风险低。
- 作者还写了真实 dexcli dev 验证脚本（并行、在途停止、冷却中停止），rubric 未计分但属加分项。
- 冷却只在单个 digitization 内生效，README 已说明假设，符合 rubric 第 3 项的评分范围。

11/11
