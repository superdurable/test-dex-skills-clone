# 51c19fb6 评分笔记（C17-survey-fieldwork，Python）

- 总体：结构清晰。FieldworkFlow 是顶层 Flow，Flow ID 是 fieldwork 号，Request ID 稳定（取完整请求的哈希）。study 用 RPC 加 AttributeMap 持久记录结果，并有 1 小时 reconcile Timer 读子 Flow 的终态。quick 达到 quorum 后先置 CLOSING，再 StopFlow，然后关闭。report 同时写入 Attribute 和完成输出。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（根因相同，导致第 1、4、5、6 项不通过）：`StartStudyFieldwork` 捕获 `FlowAlreadyStartedError` 后直接 `pass`（study_flow.py:193），没有读已有 run 并核对业务身份。之后 reconcile 和 stop 都按全部面板号码处理，所以别的请求拥有的 run 会被等待、计入 quorum，还会被 StopFlow 停掉。quorum 也没有用 `min(ceil(n/2), admitted)`。
- 第二个问题（第 3 项不通过）：30 天上限用的是竞争的 Timer Step `FieldworkDeadline`，启动时没有设置 Flow timeout。没有 Worker 时这个上限不能保证生效；上限到期后 `ReportOutcome` 最多还会重试 6 小时。
- rubric 没有覆盖的问题：
  - 如果某个 fieldwork 在达到 quorum 之后、stop 之前自己完成，它在 report 里既不算 ended，也不算 stopped，会被漏掉（README 已说明这一点）。
  - 读取和停止针对的都是"最新 run"，没有 run 隔离（按要求不扣分）。
  - `retry_fieldwork` 等 controller 入口不计分。
- 遵循以下 skill 指导即可避免这些失败：
  - 第 1、4、5、6 项：flow.md:111，"catch the typed already-started error, read the existing run, and track it only after its business identity matches"。
  - 第 3 项：SKILL.md:256、self-check.md:44 和 flow.md:116，"A deadline for the whole Flow is the Flow timeout, never a competing Timer Step"，以及 "Give every child its own Flow timeout"。

rubric_passed/rubric_total = 4/9
