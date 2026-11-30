# 6fb512e8 (Rust) grader notes

- 整体质量好：SubmissionFlow 持久 offer（Timer 循环）、AccountFlow 单循环在 INTAKE 锁下按空闲槽位取文档并用 Client 启动 top-level TranslationJobFlow，完成时 RPC 回报加 5 分钟 reconcile 回收被 stop 的 job。
- 关闭流程正确：同锁拒绝新 offer，close 后取到的文档交还给新的 SubmissionFlow（ID 含 run ID），running 结束后 force_complete_if_channels_empty 结束 run，下一个文档用 AllowIfNotRunning 重开。
- 最主要的 Dex 规则偏差：等待数用单独的 intake.waiting 计数器（RPC +1、Step -n），而不是读 WaitingDocuments Channel 的 size；在 RunTranslations 失败或取出后未提交等情况下会与 Channel 漂移。
- 其他小问题：RunTranslations 只有 10 次重试且没有 failure route，持续失败时 account Flow 会失败，Channel 里的文档随之丢失（reference 同类风险，rubric 未覆盖）；重复 offer 已完成的文档会占一个槽位直到下次 reconcile（README 已说明）。
- rubric 未覆盖的好处：offer 用每次 attempt 的 Request ID 去重；vendor ticket 由 translation number 派生。
- 失败原因分类：
  - 3: agent-slip —— dex-sdk/references/core/patterns.md:226 明写 "The admission RPC checks the Channel size, which every RPC receives. Do not keep a separate waiting counter."，channel.md:39 和 rust/primitives.md:241 也给了 `size(context)?`。
- 8/9
