# 2c476b8d (Java) 评分笔记

- 总体质量好且精简：Flow 设计与 reference 一致（一个等待 Step、四路 anyOf、Timer 优先检查、确认在拒绝之前声明），outcome Attribute 由决策 Step 一次写入。
- 主要缺陷在 controller：`OrderController.confirm/decline/cancel`（OrderController.java:23-34）对 Flow 已关闭时的 `FlowNotActiveOrNotFoundException` / `FlowClosingException` 没有任何处理，迟到的回答直接把异常抛出，未作为业务结果报告。README 也只说"Read the outcome"，没说明关闭后的调用行为。
- 其他小问题（rubric 未覆盖）：完成输出对 declined 和 cancelled 都是 "closed"，结果只在 Attribute 中；履约 Step 没有显式超时/重试配置（使用默认值）。
- 48 小时是写死的 `Duration.ofHours(48)`，没有被参数化缩短。
- 失败归因：
  - item 9 `agent-slip`：dex-app-builder/references/java/error-handling.md:119-120 和 "Closed-Flow races"（:178-182）明确说 mutation 收到 `FlowNotActiveOrNotFoundException` 要 reconcile、`FlowClosingException` 要重读终态，并给出 try/catch 示例；agent 没有照做。

12/13
