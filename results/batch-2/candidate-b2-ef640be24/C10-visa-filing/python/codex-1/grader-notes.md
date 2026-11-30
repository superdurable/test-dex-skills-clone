# eac6cdfe grader notes (Python)

- 整体质量良好且精简：结构与 74af0a0b 相同。轮询 Step 在状态变化时把 `check-status` 与 Stream 一起提交并重入自身；3 天 Timer 从提交开始；14 天 Flow timeout + handler 也正确。
- 最主要的 Dex 规则违规：`CheckDeadline` 既不持锁，也不检查状态，只靠批准时的 `with_canceling_steps` 和拒绝时关闭 Flow 来防止误记。批准恰好在 3 天边界提交时，staff 会收到一条已批准申请的 overdue 通知。README 自己也承认存在 "Concurrent deadline and completion effects"。
- rubric 没覆盖的问题：Attribute 和 Channel 的命名偏泛（`phase`、`pickup`）；`choose_pickup` RPC 不持锁，也不改状态，重复调用会多次 publish。轮询 Step 有 5 次重试，但没有失败路由。Stream 在提交前写出，重试时可能重复。没有缩短任何业务时长。
- 失败原因分类：
  - item 4 `skill-gap`：`dex-sdk/SKILL.md:134` 只禁止"由 RPC 取消的 Timer-only Step"。`core/patterns.md` 的 Polling 一节（约 286-303 行）只给出 Step options 这一种期限做法，没有覆盖"每次变化都要返回提交"的轮询，也没有说明 watchdog 要与记录结果的 Step 共用锁，并且只在 check 仍未结束时才记录。

rubric_passed/rubric_total: 10/11
