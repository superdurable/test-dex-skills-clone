# 7b1c20c1 (TypeScript) grader notes

- 整体质量中等偏好：visit 是独立 Flow，结果经 RPC 发回 Channel；一个等待 Step 用 anyOf(withdrawals, visitResults, decisions) 覆盖两个阶段，撤回排第一；StopVisit 处理了 not active 和 closing，只在真正停止时写 stoppedVisitNumber。代码挤在长行里，可读性差。
- 最严重的问题：visit 的 21 天 HANDLER 超时后 gracefulComplete，但 AwaitVisit 还在等 checks Channel（Waiting 也算 active），visit Flow 不会结束。
- 业务问题：决策后用 forceCompleteIfChannelsEmpty 回到等待 Step，迟到的撤回会推翻决策。
- rubric 没覆盖：visit Flow 不会自己去问 visit service，必须由外部调用 requestVisitResult RPC 才推进，这偏离了"简单 visit job 会问 visit service"的本意。
- 失败项原因：
  - item 6: `skill-gap`，channel.md:32 推荐用 ForceCompleteIfChannelsEmpty 排空 Channel，patterns.md:592 只把"决策消费后的取消不改变结果"写成性质，没禁止在关闭时排空取消 Channel。
  - item 8: `skill-gap`，flow.md:112-121 和 patterns.md:427-433 没说明 timeout handler 不取消 active Step（包括 WaitFor 中的 Step），handler 返回 GracefulComplete 时 Flow 要等它们结束。

rubric_passed/rubric_total: 12/14
