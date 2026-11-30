# 296256a2 / C17-survey-fieldwork 评分笔记

- 总体质量：较好。`FieldworkFlow` 是顶层 Flow，Flow ID 就是 fieldwork number；study 在 Execute 中用稳定 Request ID + `IgnoreError` + `IDReuseAllowIfNotRunning` 启动，对已存在的 run 按 `FieldworkInfo`（panel + questionnaire）做身份校验并单独记录 `Rejected`；用 Channel 报告加 20s reconcile Timer 跟踪结果；quick 关闭前通过 stop RPC 让子 Flow 调用 panel stop。全程没有锁，WaitFor 只等待，schema 完整。
- 最严重的 Dex 规则问题（item 3）：`HandleTimeout` `GoTo(reportFieldwork)`，后者 `GracefulComplete`（fieldwork.go:118,225），而 `monitorFieldwork` 仍处于活动状态；GracefulComplete 要等它结束，期间它会覆盖 `FieldworkResult`（丢掉 "ended after 30 days"）并再次上报，Execute 处于重试 backoff 时关闭可拖延数小时。skill `flow.md`（timeout handler 记录结果、上报后 force-close）和 SKILL.md 的 Flow timeout 一节（"GracefulComplete from it waits for every other active Step to end"）照做即可避免：handler 里 stop panel、上报后 `ForceComplete`。
- 业务缺陷（item 5）：quick 法定数是 `ended >= (len(panels)+1)/2`（study.go:270），没有按 `min(ceil(n/2), admitted)` 封顶；被拒绝的 admission 多时（如 n=3 有 2 个被拒，或全部被拒）quick study 永不关闭。full 分支已用 `ended+rejected == total`，quick 分支漏了。
- item 2 备注：panel 报失败时 Flow 以 `GracefulComplete` 完成、outcome 为 `failed`，而不是让 Flow 失败；失败可区分、可读，按业务行为判通过。
- 客观检查：compile 通过；`dexcli visualize` 失败，原因是 `dex:group` / `dex:explanation` 指令没有用 `name:value` 形式（例如 `text:"..."`），且缺少 `GetDexDisplay` / `GetDexSummary`。照 skill `references/fdg-authoring.md` 写指令即可避免。rubric 不计这一项。
- rubric 未覆盖的点：好的一面，stop 消息与 Timer 同时就绪时，AnyOf 只消费被选中的条件，stop 消息留到下一轮，不会丢；controller 的 retry 拒绝正在运行的 fieldwork。不好的一面，`StartStudy` 用固定 Request ID `start-<n>` 加 `IgnoreError`，同一 study number 的不同请求会被静默当成成功，不报冲突；fieldwork number `FW-<study>-<panel>` 没有长度前缀，(`A-B`,`C`) 与 (`A`,`B-C`) 会撞号（依靠 panel 校验变成 rejected）。
- 服务日志：13 次 start（1 次注入 `fieldwork_fails`）、49 次 status、1 次 stop；D1 的两次 start 用了两个不同的 reference，来自 controller 的 retry 新开 run，符合预期。

rubric_passed/rubric_total: 7/9
