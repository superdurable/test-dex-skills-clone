# 3945b00a (Python) 评分笔记

- 整体质量良好：每个 gym 一个 GymFlow；成员用每个 canonical card 一个 instance（key 为 canonical card 的 hex），写入锁加载该 instance 并带 revision 校验；签到走 Channel + 单一 consumer Step，chunk 100，按首 sequence 归档；关闭用 `force_complete_if_channels_empty` + DrainCheckIns，不丢已接受签到。
- 分页 token 是固定的 end sequence，读至多两个 chunk 加 current 并按 sequence 过滤，页面稳定。
- 不足（rubric 未计分）：consumer 用 `for_one()` 每次只处理一条签到，百万级签到意味着同样多次 Step 执行；`open` 未设 ignore_already_started，重复 open 会报错；demo 只做 1 次签到、在关闭后读第 1 页（依赖 retained run 的 snapshot RPC），没有演示翻页和并发更新。
- update 需要提交完整记录加 revision，前台需先读后写，流程比字段 patch 重，但不丢改动。
- 无失败项。

9/9
