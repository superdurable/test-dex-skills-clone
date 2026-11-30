# 35c0e8cf (TypeScript) grader notes

- 整体：简洁且业务正确。HomeVisitFlow 独立顶层 Flow，21 天 Flow timeout（HANDLER）用于应用与 partner 启动；两个等待 withdrawal 都在第一位，撤回时 stopFlow 并容忍 NotFound/NotActive/Closing，再写 stoppedVisit。
- 最严重的 Dex 规则违反：Client 通过模块级可变全局 `let deps` + `wire()` 在构造之后注入（flows.ts:24-26），而不是经 Flow 构造器传入 provider；也违反 Dex 的构造器注入原则。
- rubric 未覆盖的问题：ConductHomeVisit 在同一个 execute 里先调 report RPC 再设状态，execute 重试会重复报告（RPC 无 requestId）；visit team 直接停掉 visit 时应用不会收到报告；两个 Flow 在一个文件里导致 visualize multiple_flows（objective）。
- 失败项分类：
  - 4: agent-slip — skills/dex-sdk/references/core/patterns.md:641 写明 "Inject a Client provider through the Flow constructor."，agent 改用了模块级全局。
- 13/14
