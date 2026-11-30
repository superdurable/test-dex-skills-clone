# 86370fc8 / C2-stock-transfer 评分说明

- 整体质量：业务行为正确。CheckStock 先查库存，库存不足时 graceful_complete 并写 refused；四个阶段各占一个 Step，每个都有 1 小时 retry 和 failure 路由，分别转到 Compensate0..3。补偿按逆序撤销，失败的那个阶段也撤销（服务保证未执行的撤销是 no-op），重试 1 天后写 failed。所有 reference 都是 `<transfer_id>:<stage>` 或 `...:reversal`，services-summary 没有重复 apply。controller 用 start_flow 加 with_attribute 初始化 in_progress，再用 get_attributes 读状态。
- 最严重的问题（rubric 没有覆盖）：`dexcli visualize` 失败，有 16 个 error。7 个 Step 都缺 `dex:group` 和 `dex:explanation` 指令；Compensate 用一个类注册 4 个实例，靠 `get_step_type()` 返回 `self.name`（flow.py:151），分析器报 `dynamic_step_target`；`_opts(fail_to)` 的目标是参数传入的实例（flow.py:51），分析器报 `unknown_step_target`，因此看不到 MarkFailed 和 FailNoChange。运行时 SDK 1.45.18 接受这种写法，所以不扣 rubric 分。
- rubric 没覆盖、做得好的地方：stock check 自身 1 小时不可用时转到 FailNoChange（写 failed、不做任何改动）；补偿超过 1 天时转到 MarkFailed，并写明需要人工对账；CheckStock 还拒绝 quantity<=0；start 用固定的 request_id 加 ignore_already_started，重复 start 被去重。
- 小问题（不扣分）：STAGE_RETRY 和 REVERSAL_RETRY 可以用环境变量覆盖（flow.py:25-26），Worker 配错环境时会悄悄改变业务重试预算；STAGE 在调用前写入，只表示"最后进入的阶段"。
- 对应的 skill 指引：按 `dex-app-builder/references/fdg-authoring.md` 的 "Step groups and explanations" 在每个 Step 类上方写 group 和 explanation，并在交付前跑 `dexcli visualize`（python.md:211-221），就能避免 visualize 失败；按 fdg-authoring.md 的 "Use the Flow and Step type names that the SDK derives. Do not add type-name overrides"，把每个 Compensate 写成独立的静态 Step 类（或像参考答案那样只用一个调用全部撤销的 ReverseTransfer），failure 目标直接写类名，就不会出现动态目标。
- 时钟判断：没有用到时钟，不需要额外说明。

rubric_passed/rubric_total = 14/14
