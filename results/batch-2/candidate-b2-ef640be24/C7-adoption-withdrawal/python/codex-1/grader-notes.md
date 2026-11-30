# 27e0d1fe (Python) grader notes

- 整体质量中等：visit 是独立 Flow，Polling 观察结果再发 Channel，撤回 Channel 排第一，StopFlow 三种异常都处理了。两个 Flow 放在同一个 shelter.py，visualize 报 multiple_flows 失败。
- 最严重的 Dex 规则违反：Flow 构造时传 None，再从外部改写 Step 的 client 字段（controller.py:41-46），违反构造注入。
- 业务问题：21 天 HANDLER 超时后 graceful_complete 要等 CheckVisit 结束，visit 不会按时结束，应用也一直停在 home_visit；决策后迟到的撤回仍会改成 withdrawn。
- rubric 没覆盖：stopped_visit_number 在撤回时总会写入，即使 visit 早已结束、根本没被停止（README 承认），员工看到的信息不准确。
- 失败项原因：
  - item 4: `agent-slip`，skills patterns.md:594 "Inject a Client provider through the Flow constructor"，仓库规则也禁止构造后注入。
  - item 6: `skill-gap`，channel.md:32 推荐用 ForceCompleteIfChannelsEmpty 排空 Channel，patterns.md:592 只把"决策消费后的取消不改变结果"写成性质，没禁止在关闭时排空取消 Channel。
  - item 8: `skill-gap`，flow.md:112-121 和 patterns.md:427-433 没说明 timeout handler 不取消运行中的 Step，handler 返回 GracefulComplete 时 Flow 要等它们结束。

rubric_passed/rubric_total: 11/14
