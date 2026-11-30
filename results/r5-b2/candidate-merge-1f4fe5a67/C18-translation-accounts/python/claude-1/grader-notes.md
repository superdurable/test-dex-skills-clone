整体：质量较高。设计与参考不同：每份文档一个顶层 TranslationJobFlow（ID 即提交号），账户 Flow 是带锁状态的调度器（waiting/running 列表 + grant/bounce 通知 + 10 分钟 reconcile），等价地满足 25 并发、500 排队、关闭后退回、再次打开。
最严重的 Dex 规则问题：DispatchTranslations 在 idle 时 `graceful_complete("idle")`（vendor_account_flow.py:159-160），这只结束调度分支；NotifyTranslationJobs 和 ReconcileAccount 两个分支永远不停，Flow 不会完成，之后 offer 仍被接受却无人调度，账户永久卡住。只要账户空闲超过一个 reconcile 周期就会触发。
其他风险（rubric 未覆盖）：NotifyTranslationJobs 重试 10 次/1 小时后无 failure 处理，会让整个账户 Flow 失败；运维 retry 一个仍占 running 位的作业时，offer 返回 accepted 但不会再收到 GRANT，作业卡在 AwaitTurn。
rubric 漏掉的好点：关闭时 force_complete_if_channels_empty 等 OUTBOX 清空才结束，退回通知不会丢；vendor 幂等键为翻译号。
- item 2 失败：`agent-slip`。skills 明确写了 GracefulComplete 只结束本分支、所有分支停止后才完成（dex-app-builder/references/core/step.md:83, 90），并要求长等待 Step 加 graceful completion Condition（step.md:74-75）。
8/9
