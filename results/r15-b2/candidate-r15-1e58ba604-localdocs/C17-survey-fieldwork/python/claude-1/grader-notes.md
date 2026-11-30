# C17 run 184d1474 评分说明

- 整体质量较好：`FieldworkFlow` 是独立顶层 Flow，Flow ID 即 fieldwork number；study 在 Execute 里用稳定 `request_id` + `ignore_already_started` 启动，冲突时按 `panel-id`/`questionnaire` Attribute 校验业务身份后才认领；结果通过 report RPC 写 Channel，并有 30s reconcile Timer 用 `describe_flow` 读子 Flow 终态，覆盖团队 StopFlow 和超时。
- 30 天 Flow timeout + HANDLER 策略，handler 先调 panel stop 再 `force_complete`；quick study 达到法定数后对未结束的 fieldwork 发 stop RPC，子 Flow 在 `PollFieldwork` 里调用 panel stop，停止付费。
- WaitFor 都只构造条件，没有外部调用；没有 lock；schema 完整。services log 显示无重复 apply、无多 reference。
- 最严重的 Dex 规则问题：被拒绝的 admission（fieldwork number 被别的请求占用）记录为 `status="failed"`（study.py:114），没有单独的 rejected 状态。结果是 full study 报告把它列成失败，quick study 的法定数把它算作已结束（study.py:77、159），可能在自己真正结束的 fieldwork 不足 ceil(n/2) 时就关闭并停掉其余 fieldwork。item 1 与 item 5 因此失败。
- 次要：panel 失败时子 Flow 以 `graceful_complete` 携带 failed 状态结束，而不是 `force_fail`；业务上可读出失败，按等价设计通过 item 2。
- 次要（rubric 未覆盖）：fieldwork 轮询间隔 10s、study reconcile 30s，对持续数天到数周、最多 500 个 panel 的场景会产生大量 Step 执行和 Client 调用；应按文档时长选更长的间隔（参考用 6 小时）。
- rubric 未覆盖的优点：认领前二次 `describe_flow` 确认 run 未变；对 FlowNotActive/Closing 的处理幂等；Client 通过 Deps 惰性注入，与参考的 lambda provider 等价。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/flow.md#child-jobs-with-their-own-identity` 写明身份不匹配的 run "is not this parent's child, so never wait for, count, or stop it"，并要求对 rejected child 按业务策略单独记录；按它为 rejected admission 建独立状态，并在 `needed()` 和 `_ended()` 中只统计 admitted fieldwork，即可同时修复 item 1 和 5。

rubric_passed/rubric_total: 7/9
