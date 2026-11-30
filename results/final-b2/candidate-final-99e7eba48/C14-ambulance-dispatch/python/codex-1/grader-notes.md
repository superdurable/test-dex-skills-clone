# 8d1bdd42 (Python) grader notes

- 整体质量差：只有三个 Step。三家 geocoder 的竞速和五个站点的"先到两个"都写在单个 async Execute 里，用 asyncio task 实现。没有用 GoToMany、Join 或 sibling cancel。
- 最严重的 Dex 违规是把并行业务分支放在一个进程内。Worker 被替换或 Execute 超时后，Step 重试会重新打开三个计费请求、重新向五个站点要人。"先到的两个"也不是 Dex 提交顺序，换一个 Worker 就丢了。
- 派车引用稳定，Attribute 齐全，controller 正确。
- rubric 没覆盖：provider 来自 fake 返回值里的 `Location.provider`，Flow 自己不记录是哪家 provider。
- 失败归因：
  - item 1: agent-slip。dex-sdk/SKILL.md:54,128 把并行工作路由到 GoToMany，core/patterns.md:31,157-163 给出 First-win。skill 没写"不要在一个 Execute 里竞速"这条反模式，可以补上。
  - item 2: agent-slip。core/patterns.md:40 有 Execute failure recovery，core/patterns.md:120 要求决定耗尽的分支怎么走。agent 改成了进程内重试。
  - item 3: agent-slip。依赖 item 1：没有 winner Step 的提交，core/patterns.md:163 "Make the winning result durable" 没被落实。
  - item 4: agent-slip。core/patterns.md:29,99 把"n of m branches"路由到 Join 的 Partial join。
  - item 5: agent-slip。core/patterns.md:138-144 有 cancelling partial join 的骨架。python/python.md:230 提醒 asyncio task 在 Worker 替换时会消失。

5/10
