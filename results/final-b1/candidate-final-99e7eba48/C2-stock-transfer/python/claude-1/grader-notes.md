# 6b59555e (Python) 评分笔记

- 整体质量好：四个 stage 各一个 Step，1 小时 retry 后进入 ReverseTransfer（1 天 retry），用原 reference 倒序调用全部 undo（未执行的为 no-op，与参考答案一致），reversal 失败一天后 AbandonReversal 标记。reference 稳定且区分操作，命名清晰。
- CheckSourceStock 的失败路由也进 ReverseTransfer，结果为 failed 而非 refused；undo 均为 no-op，未扣分但语义略混。
- 失败项 3：`failure_demo.py:6` 把模块常量 `STAGE_RETRY_LIMIT` 改为 5 秒，Flow 在 `get_step_options` 时读取该全局，演示中业务 retry 窗口被缩短。
  - 3: `skill-gap` — dex-sdk/SKILL.md:136 只针对 Timer 类业务 deadline（"skip the Timer through the Client"），core/testing.md:33 又要求验证 exhausted-retry route，但 skills 没说明如何在不缩短长 retry budget 的情况下测试耗尽路径（例如 fake 抛出 non-retryable 错误）。
- 失败项 9：定义了 `IN_PROGRESS` 但从未写入，运行中的转账 status 读出来是空字符串。
  - 9: `agent-slip` — dex-sdk/SKILL.md:137 规定 Steps 写入结果状态，首个 Step 计算初始状态；Agent 自己声明了 in_progress 却没有写。
- 最严重的 Dex 规则问题：演示脚本缩短业务时长。

rubric_passed/rubric_total: 12/14
