# f84837d0 / C7-adoption-withdrawal 评分笔记

- 总体：质量高且工程化很重。家访是独立的 `HomeVisitFlow`，由 Client 启动，先 held、后 release，对账严谨；booking reference 用 run ID，stop、timeout、恢复路径都会去 provider 取消；所有外部调用都在 Execute 中；compile 和 visualize 都通过。
- 最严重的问题：用固定 2 秒 wall-clock 的 `ARBITRATION_WINDOW`（adoption.py:21、216）裁决撤回。`decide` 已受理并回复 `decision_pending`，`AwaitCounselor` 也已消费 DECISION，之后 2 秒内的 `withdraw` 仍能推翻决定（adoption.py:305-313），违反 "A withdrawal after the counselor's decision changes nothing"。item 5 和 item 6 同时失分，根因相同。
- 换机制但判 pass：撤回不走 Channel，而是加锁 RPC 加 canceling steps 再加 follow-up Step，符合 rpc.md 的 "Cancel running Steps from an RPC"，按 rule 2 判 item 3 pass；停止访问不用 `StopFlow`，而是调用家访 Flow 的 `stop_visit` RPC 去 provider 取消，item 4 pass。held/ready 阶段跳过 cancel 是安全的，因为 `BeginBooking` 在同一把 `VISIT_LOCK` 下先把状态改成 booking，之后才会 book。
- rubric 遗漏的坏处：两个 Flow 在 21 天里每分钟轮询一次（头一分钟每 2 秒），每个 Flow 约 3 万次 Step，history 和 provider 负载偏重（reference 是 6 小时）；`ConfirmVisitStopped` 写 STATE 时没加锁，对应 visualize 的 `lock_requirement_not_declared` warning，实际无害，因为此时其他写入方都会拒绝写入。
- rubric 遗漏的好处：partner 启动、身份不一致（`identity_conflict`）、withdraw 与 StartVisit 的竞态都处理了。
- rubric 没有列出 skill 的第三种定义（control-structures.md 中 locked round 的 "Rank every event admitted before the decision closes"）。本方案近似它，但多了 2 秒宽限，skill 的 recipe 是第一个 wake-up 到达就仲裁。建议 rubric 明确：真正的 locked round 是否可以判 pass。
- 可避免失败的 skill 指导：control-structures.md 的 "Cancel with child Flows"（withdrawal Channel 放在 AnyOf 的第一位）；或 "Close a reply window with an Attribute lock"（`decide` 与 `withdraw` 在同一把锁下关闭窗口，先提交者胜）；如果选 locked round，就在第一个 wake-up 时仲裁，不额外加固定延时。
- 得分：12/14
