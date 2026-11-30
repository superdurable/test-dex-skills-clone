# 7e00b4cc / C7-adoption-withdrawal 评分笔记

- 总体：质量较高。`HomeVisit` 是独立的顶层 Flow，有稳定的 visit number 和 21 天 `FlowTimeoutPolicy.CANCEL`。父 Flow 用 Timer reconcile 轮询结果，这是 skill「Child jobs with their own identity」认可的写法。撤回走 RPC 加 Channel，并用 `withdrawalRequested` Attribute 兜底，停 visit 用的是 visit 自己的 `stopVisit` RPC，Client provider 通过构造函数注入。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`AwaitCounselor` 已经消费了 decision，却用 `forceCompleteIfChannelsEmpty(result, FinishWithdrawal, withdrawals)` 关闭（`src/adoption.ts:200`）。decision 被消费后到的 withdrawal 仍会把结果改成 withdrawn，违反「顾问决定后撤回不改变结果」。README 把这当成有意设计（"including one that arrives while the deciding Step is running"）。
- 只要遵守 `references/core/patterns.md`「Cancel with child Flows」的 "Once the decision is final, close without consuming the cancel Channel. Do not close with ForceCompleteIfChannelsEmpty on it and fall back to a cancel path"，以及 `channel.md:35`，就能避免第 6 项失败。
- rubric 没覆盖的缺点：
  - 父 Flow 在 visit 进行中每 5 分钟轮询一次，21 天约 6000 轮，每轮 `AwaitVisit` 加 `EvaluateVisit` 两个 Step，history 很重。SKILL.md 的「Flow boundaries」和 Polling 都提到这个成本，让 visit 通过 RPC 回报会轻很多。
  - visit 失败要等到下一次轮询才生效，在这段延迟里撤回会把 declined 变成 withdrawn。
  - 状态 Attribute 在 approved/declined 时没有更新，失败的 visit 后还停在 `home_visit`。只有 controller 合并 Flow output 时才看得到最终状态，Dex Web 或直接读 Attribute 的人会看到过时的状态。第 9 项按「机制不同但保证相同」判了通过。
- rubric 没覆盖的优点：start 时用 Request ID 加 `ignoreAlreadyStarted`；对 visit number 前缀做了保留；读 visit 状态时核对 run ID，不会混用另一个 run 的数据；`submitDecision` 在撤回后拒收；补了 partner 重试和 recheck RPC。
- 第 2 项判通过的理由：父 Flow 通过 Client 读 visit 的 Attribute 和 run 状态，不读 Flow output。结果与 complete 在同一次提交里写入，可靠性等价。
- 第 4 项判通过的理由：用 `stopVisit` RPC（cancelingSteps 后 graceful close）代替 Client `StopFlow`，"no visitor is sent" 的保证相同，not-active 和 closing 都按已停止处理。

rubric_passed/rubric_total: 13/14
