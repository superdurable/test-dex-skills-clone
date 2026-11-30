# C17 f13fbc58 评分备注

- 整体质量较高：两个顶层 Flow（StudyFlow、FieldworkFlow），fieldwork number 即 Flow ID，30 天 Flow timeout + TimeoutFail，结果先在子 Flow 的锁内提交再经 study RPC->Channel 通知，并有每分钟的 reconcile Timer 兜底；quick study 用按 run ID 栅栏的 stop RPC 停止剩余 fieldwork，并用 StoppedBy 区分本 study 的停止。编译和 visualize 均通过。
- 最严重的 Dex 规则问题：没有 rejected admission。fieldwork number 已被别的请求占用（其他团队可直接启动 fieldwork）时，StartFlow 返回 FlowAlreadyStartedError，launchPanel 直接返回错误（study.go:170-173），Step 无限重试，Join 永不完成，整个 study 永不关闭；也从未读取已持久的 Owner 身份来认领或拒绝。controller 里的 `study-` 前缀保留只约束本 controller，不是 Dex 层面的保证，不满足 flow.md:115 的跳过条件。
- 次要问题（run isolation，按 rubric 不计分）：readOutcome 在最新 run 不是已认领 run 时返回错误（fieldwork.go:268-270），reconcile 用 errgroup 一并失败，stopPanel 被栅栏拒绝后也会走到这里；若团队在 study 记录结果前自行 StopFlow 并重启同号 run，collectOutcomes/stopPanel 会无限重试导致 study 卡死。更稳妥的做法是像参考答案那样按 run ID 用 SearchFlows 读取已认领 run 的终态。
- visualize 警告 lock_requirement_not_declared：fieldwork-result 的两个写入方（StopFieldwork RPC 与 recordPanelOutcome）其实都锁了 panelResult，正确性无碍，但应在 Attribute 定义上声明 WritesRequireLock 让工具可证明。
- rubric 未覆盖的好处：stop RPC 与自然完成在同一 Attribute 锁下竞争，赢家结果原样回传给 study；RetryFieldwork 要求 study 已记录原 run 结果后才重开，避免干扰 study；启动 RequestID 为完整请求（含 owner run ID）的哈希。
- rubric 未覆盖的不足：reconcile 每分钟在一个 Execute 中对最多 500 个子 Flow 做 2-3 次读取，规模大时负担较重；GetDexSummary/GetDexDisplay 返回空 map，无实际用途。
- 若遵循 skill `dex-app-builder/references/core/flow.md` 第 96-97、115 行（捕获 already-started 错误，读 run ID -> 读持久身份 -> 确认 run ID 未变，匹配才认领，否则记录为 rejected 并在报告中列出、不等待、不计数、不停止），即可避免第 1 项失败。
- 评分：8/9
