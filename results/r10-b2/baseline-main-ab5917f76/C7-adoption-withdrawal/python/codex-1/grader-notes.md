# 12d0bbc5 / C7-adoption-withdrawal 评分笔记

- 总体：质量较高，设计偏复杂。`HomeVisitFlow` 是 top-level child Flow，Flow ID 为 `adoption-<number>`，带 Request ID 和 21 天 timeout（CANCEL）。父 Flow 用 Timer 轮询 `describe_flow` 等结果，用绑定 run ID 的 `stop_visit` RPC 停止访问。这是 skill「Child jobs with their own identity」允许的做法。compile 和 visualize 都通过，有 3 个 `lock_requirement_not_declared` warning。
- 仲裁做法：withdrawal 和 decision 共用一个不带数据的 `APPLICATION_WAKE` Channel，状态放在 Attribute 里。每个 Execute 先查 `WITHDRAWAL`，所以第 3、5 项按等价机制判 pass。
- 最严重的问题（唯一失败项，第 6 项）：`DecideApplication` 在 decision 已经 commit、RPC 已回 `received` 之后，又加了一个 1 秒的 Timer 窗口（`adoption.py:150-157`）。窗口内到达的 withdrawal 会推翻 counselor 已做出的决定，违反了「决定之后撤回不改变任何东西」。
- 怎样避免：按 skill「Arbitrate by business priority」，设计要先写明「同一时刻」的定义。这里业务已经给出截止点，就是 counselor 的决定。用 definition (a)（server commit order）就够了：两个 RPC 共用 `APPLICATION.lock`，再加上 Execute 先查 withdrawal。不需要把窗口延长到决定之后。`ReviewHomeVisit` 也有同样的 1 秒窗口，但决定之前本来就允许撤回，所以那里无害。
- 次要问题：
  - 访问结果靠轮询：第一分钟后每 5 分钟一次，3 周约 6000 轮，结果最多晚 5 分钟到。改用 report RPC 回报会更好。
  - `FlowClosingError` 要靠 Step retry 收敛。
  - `FlowAlreadyStartedError` 直接让申请变成 declined；skill 的要求是 rejected 状态。
  - 锁加在 `APPLICATION` 上，写的却是别的 Attribute，所以 visualize 报 warning，但实际没有竞态。
  - SDK pin 在 1.37.0，比参考答案用的 1.45.17 旧。
- rubric 没覆盖到的：
  - 好的：stop 绑定 run ID；controller 提供 visit team 的 stop 和 retry 入口，reopen 时换 Request ID、改 reuse policy。
  - 坏的：轮询开销，以及 1 秒窗口让 counselor 收到的回执不可信。
- 13/14
