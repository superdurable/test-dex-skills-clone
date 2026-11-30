# 04bd04c5 (Python) grader notes

- 整体：两个 Flow 写在一个 app.py，设计基本正确但偏简略。HomeVisit 是独立 Flow，21 天 Flow timeout（HANDLER）同时用于应用与 partner 启动；申请只有一个循环等待 Step AwaitApplication 同时等撤回、visit 结果和决定，WITHDRAW 声明在最前。
- 最严重的 Dex 规则违反：CloseApplication 用 force_complete_if_channels_empty 在 WITHDRAW 上兜底走撤回路径，导致决定已被消费之后到达的撤回会把 approved 改成 withdrawn（状态先写 approved 再被覆盖成 withdrawn）。
- 其它 rubric 未覆盖的问题：stop_flow 只在成功时写 stopped-visit-number（可以接受）；visit team 直接停掉 visit 时应用不会收到报告，会一直等待（无 reconcile）；visualize 因一个文件里两个 Flow 报 multiple_flows（objective）。
- 失败项分类：
  - 6: agent-slip — skills/dex-sdk/references/core/patterns.md:639 明确写 "Once the decision is final, close without consuming the cancel Channel. Do not close with ForceCompleteIfChannelsEmpty on it and fall back to a cancel path: a late cancel would then override the decision."
- 13/14
