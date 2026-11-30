# 37937c12 / C17-survey-fieldwork 评分笔记

- 整体质量较高：fieldwork 是独立的顶层 Flow（ID = `fieldwork-<number>`），study 在 Execute 中用完整输入的 sha256 作为 Request ID、`IDReuseDisallow` + ignore-already-started 启动；30 天 Flow timeout 在每个 start 上设置；结果通过 RPC -> Channel 加 15 分钟 reconcile Timer 双路径持久记录，按 index 去重，StopFlow、timeout、失败都能被计为结束；quick 达到 ceil(n/2) 后通过 child 的 `StopFieldwork` RPC 逐个停止并记录被停止的编号。
- 最严重的 Dex 规则问题（item 1）：没有"已存在 run 的业务身份比对 / rejected admission"路径。同一 Flow ID 被另一个请求先启动时，`IgnoreError` 不生效（只对相同 Request ID 生效），`StartStudyFieldwork` 返回 `FlowAlreadyStartedError` 并无限重试，整个 study 卡死，后续批次也不再启动。`study.` 前缀保留只在本 controller 校验，无法约束"其他团队直接启动 fieldwork"，因此不满足 skill 中"只有映射本身保证只能被同一逻辑请求重放时才可跳过身份检查"的条件。
- rubric 未覆盖的点：reconcile 只在本轮没有 notice 时运行（study.go:210），notice 持续到达时会推迟 reconcile，但最终会触发，影响不大；reconcile 和 stop 都作用于该编号的 latest run（未做 run 隔离，rubric 允许）；`flows.client` 在 Registry 构建后才赋值，相当于 provider，可接受。
- 优点：fieldwork 结果写入有 `fieldworkOutcome` 锁且 Step 内复查，stop 与完成之间无竞争；Client 调用全部在不持锁的 Step 中；`FinalizeFieldwork` 用稳定 Request ID 回报，被 study 自己停止时不再回报。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md` 的 "Child jobs with their own identity are top-level Flows" 和 `references/core/flow.md#child-jobs-with-their-own-identity`：捕获 already-started 错误，读取现有 run 的已存储业务身份，匹配才认领，否则记录为 rejected admission，不等待、不计数、不停止。
- 8/9
