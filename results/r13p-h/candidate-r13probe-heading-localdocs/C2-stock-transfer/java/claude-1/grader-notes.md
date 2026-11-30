# 691baca1 / C2-stock-transfer 评分说明

- 整体质量高：check 加四个 stage 各占一个 Step，每个 stage 重试 1 小时后经 `onExecuteFailureProceedTo(Compensate)` 进入 reversal；reversal 重试 1 天，结束时 `forceFail`。
- 引用设计正确：`transferId:<stage>` 和 `transferId:reverse:<stage>`，跨重试稳定，每个操作各不相同。reversal 传 `original_reference`。services-summary 里没有 applied_more_than_once，也没有 several_references。
- Compensate 用 `transfer-progress` 记录到了哪一步，按从新到旧的顺序撤销，也撤销正在进行中的 stage（可能已超时后生效），没生效时撤销是 no-op。设计比参考答案更精确。
- 状态：start 时用 `addAttribute` 写 `in_progress`，Steps 再写 refused、completed、failed。refused 用 `forceComplete`，属可接受替代。
- 最严重的 Dex 规则问题：每个 Step 都没有 `dex:group` 和 `dex:explanation` 指令，`dexcli visualize` 报 14 个 error（v2_step_group、v2_step_explanation），objective visualize 判 fail。rubric 没有覆盖这一项。
- 按 `dex-app-builder/references/java/java.md` 的 Dex Web metadata 小节和 `core/cli.md` 的要求，给每个本地 Step 加上这两个指令，就能避免这个问题。
- 小问题（不计分）：CheckStock 也套用了 stage 的选项，get_stock 持续失败 1 小时后会进入 Compensate 并标记 failed；这时 progress 为空，不会撤销任何操作，行为正确。retry 总时长可以用 system property 覆盖，默认值符合要求。
- visualize 的 unreachable_step 警告是因为 Compensate 只能经 failure route 到达，属于分析器的局限，不是设计问题。
- rubric 没覆盖的好设计：CompensationAbandoned 在 reversal 超过 1 天后标记 failed 并提示人工对账；start 用 `requestId` 加 `ignoreAlreadyStarted`，重复提交只算一次转账。

rubric_passed/rubric_total: 14/14
