# 4cb05af0 C17-survey-fieldwork 评分备注

- 总体：设计质量较高。fieldwork 是独立的顶层 Flow，Flow ID 只由 fieldwork number 派生；study 在 Execute 里通过 Client 启动它，Request ID 稳定，并用持久化的 `FIELDWORK_REQUEST` 判断是否认领已有 run。有 2 分钟的 reconcile Timer。30 天 Flow timeout 配了 handler，panel 停止走 child 自己的 `request_stop` RPC 加 `StopPanel`。没有 WaitFor 调外部系统，也没有锁冲突。compile 和 visualize 都通过。
- 最严重的问题：被拒绝的 admission 记成了独立的 `rejected` 状态，但 `CollectPanelOutcomes` 遇到任一 rejected 就停掉其余 fieldwork，最后 `force_fail` 整个 study，不出报告（study.py:119-136）。按 rubric 说明只在 item 4 扣分。
- item 5 另有独立缺陷：quick quorum 用 `len(outcomes)` 计数，而 outcomes 里包括 rejected，所以不是 `min(ceil(n/2), admitted)`。
- 小问题（不扣分）：child 的 start Request ID 只绑定 fieldwork number，questionnaire 不在里面。它靠 study Flow ID 的 Disallow 复用间接唯一，严格来说没有绑定完整请求。panel 报告失败时 Flow 以 completed 结束，失败作为 outcome 记录，不是 Flow 失败；我按业务等价判了通过。
- 默认 5 秒轮询，fieldwork 要跑几天到几周，history 会很长；rubric 没有覆盖这一点。
- rubric 没覆盖、但做得好的地方：`StopPanel` 在 start 回复丢失时先 stop 再用同一 reference 重发 start，确保付费停止；stop RPC 用 reference 校验，不会停掉别人的 run。
- services log 里 `VERIFY-MANUAL` 被 apply 两次，用的是两个 reference，是 retry 路径结束后重新启动的预期行为，不是重复副作用。
- 能避免失败的 skill 指引：flow.md「Child jobs with their own identity」里写明「not this parent's child: never wait for, count, or stop it」。遵守它就不会把 rejected 计入 quorum。被拒绝时还应该选「record it and continue」，不选「stop the admitted children and fail」（本 case rubric 判后者不通过）。

rubric_passed/rubric_total: 7/9
