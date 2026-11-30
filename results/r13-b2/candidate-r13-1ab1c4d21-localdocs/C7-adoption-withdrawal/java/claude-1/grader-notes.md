# 9cce4cf8 / C7-adoption-withdrawal 评分笔记

- 整体质量高：两个顶层 Flow（`AdoptionApplicationFlow`、`HomeVisitFlow`），visit 用稳定 Flow ID `HV-<no>` 和稳定 requestId 从 Step 经 Client 启动，结果通过 `reportVisitResult` RPC 写回父 Flow，并有 30 分钟 reconcile Timer 兜底，和 skill 里 "child jobs with their own identity" 的 direct-record 变体一致。
- 同一时刻优先级采用定义 (a)：三个写 RPC 和等待 Step 的 Execute 共用 `status` 锁，README 明确写了先提交者胜；visit 结果也是 RPC，所以 (a) 覆盖全部情况。
- 撤回时用子 Flow 的 `stopVisit` RPC 代替 Client `StopFlow`（skill flow.md 明确允许"需要子 Flow 自己收尾时用 stop RPC"），并且应用自己无条件调用 visit service 的 cancellation，双重保证不派访客；只有 visit Flow 根本不存在时才跳过 cancel，此时不可能有在途预约。
- 21 天 Flow timeout 用 HANDLER 策略，handler 取消预约并以 `expired` 结束；partner 直接启动走同一组 start options。服务日志无重复 apply、无多 reference。
- 最严重的 Dex 规则问题（不影响评分）：`AdoptionApplicationFlow.setVisitFlow` 是构造后注入的 setter（AdoptionApplicationFlow.java:307），违反 java.md 和仓库"constructor injection、不加 SetXyz"规则；应把 `HomeVisitFlow` 实例通过构造函数传入。
- 次要问题：`stopVisit` RPC 和 `reportVisitResult` 都没带 run ID，partner 在同一 visit number 上 reopen（`ALLOW_IF_NOT_RUNNING`）时可能停错 run 或接收错 run 的结果（flow.md 建议把 stop/report 绑定 claimed run ID）；StartHomeVisit 失败重试且已撤回时，若首次尝试用了 `-2` 号码会导致停错 visit，属极端边界。
- rubric 没覆盖到的：reconcile Timer 每 30 分钟一次、最长 21 天，history 增长较多但可接受；`ReconcileVisit` 在 Execute 里调用自身 RPC 来写结果，绕但正确。
- 若遵循 java.md "Inject business dependencies through the Flow constructor" 即可避免 setter 问题；遵循 flow.md "Tie reads, reports, and stops to the claimed run ID" 即可避免 run 混淆。

14/14
