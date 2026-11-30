# 151927b5 (Python) 评分说明

- 总体：Flow 正确实现 Deferred choice。先查 Timer，再按 confirm、decline、buyer cancel 的声明顺序路由；outcome、note、decided_by 写入 Attribute，并作为完成输出；48 小时常量写死，测试用 `skip_timer` 让 Timer 触发。
- 最严重的问题：controller 的 `confirm/decline/cancel`（`controller.py:54-62`）不捕获 `FlowNotActiveOrNotFoundError`，Flow 关闭后再调用会直接抛出。Flow 内 RPC 只在运行中的 run 返回 `accepted=False`。
- rubric 遗漏：测试 `test_decline_then_late_confirm_ignored` 名不副实，没有真的发送迟到的 confirm；`expire_answer_deadline` 吞掉所有 `DexServiceError` 重试，属于可接受的测试辅助。
- 失败原因分类：
  - item 9: `agent-slip` — `dex-sdk/references/python/error-handling.md:81` 写明 "Catch `FlowNotActiveOrNotFoundError` from a mutation, then reconcile"，`core/patterns.md:575` 写明 Flow 关闭后 Dex 拒绝该 RPC。
- 遵循 python/error-handling.md 的 mutation 错误处理即可避免。

12/13
