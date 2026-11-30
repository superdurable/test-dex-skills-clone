# 084d18bc / C17-survey-fieldwork 评分笔记

- 总体：设计简洁且大体正确。fieldwork 是独立顶层 Flow（`fieldwork-<number>`），study 在 `StartFieldwork` 的 Execute 里用稳定 Flow ID、完整请求派生的 Request ID、`DISALLOW` 加 `ignore_already_started` 启动子 Flow，并设 30 天 timeout。`ended` Channel 加 1 分钟 reconcile Timer 记录每个终态，quick 达到 quorum 后对未结束的 fieldwork 调 `stop_flow` 并记录编号。compile 和 visualize 都通过，只有 warning。
- 最严重的 Dex 规则问题（item 1 不通过）：没有 rejected admission 路径。controller 的 `start-fieldwork`/`retry-fieldwork` 用另一个 Request ID 启动同一 fieldwork number（controller.py:26-30）。study 启动撞上这种运行时，`FlowAlreadyStartedError` 没有被捕获（study.py:28），Step 会重试 2 小时后让整个 study 失败。同一个循环里后面的 panel 也不会启动。代码也没有核对已有运行持久化的业务身份。
- 其他缺陷：`NotifyStudy` 的 `except (FlowClosingError, FlowNotActiveOrNotFoundError, force_complete)`（fieldwork.py:38）把函数 `force_complete` 放进了异常元组。只要 `invoke_rpc` 抛出任何异常，Python 都会改抛 `TypeError`。所以 study 已关闭或正在关闭时，子 Flow 会按默认策略重试约 4 小时，然后以 FAILED 结束，而不是正常完成。rubric 没有覆盖这一点；主路径不受影响，所以 item 2 仍判通过。
- rubric 漏掉的地方（不计分）：子 Flow 先通过 RPC 报告结果、之后才完成，study 把报告直接当作“已结束”，与参考实现的“报告只做唤醒”不同。按业务看可以接受。reconcile 和 stop 都作用在最新一次运行上，没有隔离 run。团队 stop 后重试会被误读或误停。按 rubric 这不判失败。
- 次要：Client 通过一个 `Dependencies` 空对象在构造后赋值（controller.py:45-48），接近 provider 写法，按 rubric 算作经构造函数注入。`Report`/`Outcome` 类型名偏泛，但还算领域名。
- 能避免失败的 skill 规则：`dex-app-builder/references/core/flow.md` “Child jobs with their own identity” 第 111 行：多个入口不共用同一个 Request ID 时，要捕获 typed already-started error，读取已有运行，业务身份匹配后才跟踪。另见 `references/core/error-handling.md` 的 start-first reconcile 规则；照做就会有 rejected admission 分支。
- rubric_passed/rubric_total = 8/9
