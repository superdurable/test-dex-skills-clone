# a5aa4e86 / C7-adoption-withdrawal 评分说明

- 总体：两个顶层 Flow（`AdoptionApplication`、`HomeVisit`），visit 由 Step 用稳定 Flow ID 和 `request_id` 通过 Client 启动，结果靠 `report_visit` RPC 回报。withdraw 不走 Channel，而是在 `APP.lock` 下用 `RPCResult` 的 `next_steps`/`canceling_steps` 取消等待 Step 并调度 `StopHomeVisit`。设计不常规，但能跑通，持久性和锁的使用都对。compile 通过；visualize 失败只是因为一个文件里有两个 Flow（`multiple_flows`），不是设计错误。
- 最严重的 Dex 规则问题（第 5 项失败）：没有实现"同一时刻 withdrawal 优先"。decision、visit 结果和 withdrawal 都靠同一把锁串行，谁先 commit 谁赢。decision 或失败的 visit 结果先 commit 后，wake 还没被消费，这时到达的 withdrawal 会被拒绝。README 明确把这条需求改写成"以锁的 commit 为序"，等于拒绝了业务要求。
- rubric 没覆盖到的问题：(1) visit Flow 只有在有人调用 `check_visit` RPC 后才去问 visit service，不会自己发起，否则只能等 21 天 Timer 以 fail 结束；(2) application 还处在 `starting_visit` 时（比如 `StartHomeVisit` commit 失败后重试），`report_visit` 会被忽略，结果丢失，application 永远卡住；(3) visit 还没启动时就 withdraw，`stopped_visit` 也会记录一个实际不存在的 visit number；(4) `stopped_visit` 存的是 visit number 而不是 Flow ID（能确定性地换算，可以接受）。
- 做得好的、rubric 没奖励的：`StartHomeVisit` 在 execute 期间持有 `APP` 锁，把"withdraw 时子 Flow 已启动但没被记录"的窗口关上了；stop/report 都是幂等的，not found 和 closing 都当成已停止。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 "Cancel with child Flows"——withdraw RPC 发布到取消 Channel，每个 wait 都用 `AnyOf` 并把取消条件放在第一位，visit 用 SubFlow 加自己的 Flow timeout。另外，`channel.md` 说明取消 Channel 在决定定案后保持不 drain。
- 13/14
