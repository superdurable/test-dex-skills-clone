# C18 c6f6375d 评分笔记

- 整体：代码完整、可编译、visualize 通过，并有重启验证脚本（`.verify/full.py`）。但设计没有用 skill 推荐的「长生命周期父 Flow + N 个 worker Step 用 ForOne 取 Channel」，而是自造了一个 permit 系统：`VendorAccount` 用 Attribute 列表 `RUNNING`/`WAITING` 记录名额，`Translation` Flow 自己用 Timer 轮询账户 RPC 申请名额，账户用 10s Timer 轮询 `describe_flow` 回收名额。
- 最严重的 Dex 规则问题：并发上限靠「计数器 + Timer 重试」实现（item 2 明确的 fail 形态），违反 SKILL.md 中 "At most N jobs run at once per owner" 一行（N 个 worker Step + ForOne、不保留单独计数）以及 "Wait with Attribute match, not polling"。后果：名额释放要等对账轮询，等待中的文档只有队首按 15s+jitter 逐个申请，空出的名额在有文档等待时闲置；被 stop 的翻译在下次对账前仍占名额。
- item 3 判过：`WAITING` 是精确 run 身份组成的队列本身，在同一把锁下增删，并与 Flow 实际状态对账，不是会漂移的计数器；但用 Attribute 列表代替 Channel 偏离了 skill 的 "Admission checks the flag and the Channel size"。
- item 4、7 判过：关闭在同一把锁下记录；已授权的翻译继续；等待中的文档本身由各自的 Translation Flow 持有，不会丢；账户结束后再 offer 时用 `ALLOW_IF_NOT_RUNNING` 重开；翻译是顶层 Flow，vendor key 用翻译 run_id，后续文档不会重复。
- rubric 没覆盖的问题：大量等待中的 Translation Flow 每 15s 各自调 `get_attributes`/RPC，加上账户每轮对最多 525 个 Flow 调 `describe_flow`，负载随等待数线性增长；关闭后被清出的等待文档会在账户结束后立刻重开它（README 已说明）。
- rubric 没覆盖的优点：提交号到翻译号的映射稳定、对 already-started 做了文档比对；controller 提供 lookup/retry/stop。
- 避免 item 2 失败的 skill 指引：SKILL.md 第 264 行的 Long-lived parent + Back pressure 组合（patterns.md#long-lived-parent、#back-pressure），以及第 207 行 "Wait with Attribute match, not polling"。

rubric_passed/rubric_total: 8/9
