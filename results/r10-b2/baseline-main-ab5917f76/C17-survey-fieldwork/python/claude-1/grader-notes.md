# 0b9a1b0c C17-survey-fieldwork 评分笔记

- 总体质量较高：fieldwork 是独立的顶层 Flow（Flow ID = fieldwork number），study 在 Execute 里用稳定 Request ID + `ignore_already_started` 启动，已存在的 run 只在 `FW_STUDY`/`FW_PANEL` 匹配时才认领，否则记为 `REJECTED`；结果走 RPC -> Channel，再加 6 小时 reconcile Timer 读子 Flow 终态，覆盖失败、超时和团队手动 stop。
- 30 天 Flow timeout 在唯一的启动入口 `start_fieldwork` 里统一设置；timeout handler 走 `force_fail`，不会等工作 Step。
- 没有任何 lock，report RPC 只往 Channel 发消息，所有 `PANELS` 写入都在串行的 Step 里，避开了 lock 下调外部系统的问题。
- 唯一扣分（item 5）：所有 panel 都是 rejected admission 时，`StartFieldwork` 仍转到 `AwaitFieldwork`，要等报告或 6 小时 Timer 才关闭，不是 rubric 要求的立即关闭。baseline skill 没有针对「等待数量为 0」的明确规则；参考答案先在 `AwaitFieldworkAdmissions` 算出 `min(ceil(n/2), admitted)` 再等待，数量为 0 时 `StartFieldwork` 之后直接进入关闭 Step 即可避免。
- 最严重的 Dex 规则问题：无明显违规。次要：`Wiring` 在构造后再赋值 `client`，属于构造后注入（仓库 DI 规则不推荐），但效果等同参考答案的 `client_provider`，未扣分。
- rubric 没覆盖的：fieldwork number `fw-<study>-<panel>` 有歧义（`A-B`+`C` 与 `A`+`B-C` 冲突），靠身份校验变成 rejected admission 而不是混用 run，结果安全但会让第二个 study 永远拿不到那个 panel；参考答案用长度前缀避免冲突。
- 其他：reconcile 只在 6 小时内无报告时触发，报告频繁时会推迟，但报告有限，不会卡死；`StopRemainingFieldwork` 用 `StopFlow` 停最新 run（run 绑定属业务选择，不计分）。

8/9
