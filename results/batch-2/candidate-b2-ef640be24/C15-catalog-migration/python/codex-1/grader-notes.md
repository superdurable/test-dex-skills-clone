# d373b10c 评分说明（Python）

- 整体质量较好：goToMany 启动 reader 与单一 writer 链（AwaitPage for_one -> 每条记录一个 WriteRecord Step），导出调用有自己的 70 秒超时和 90 秒 method timeout，最后一页作为结束标记，writer 写完最后一条才 graceful_complete 并带 Counts。
- 最严重的问题：FetchPage 没有设 heartbeat_timeout，一分钟的静默导出调用会撞上默认一分钟的 heartbeat timeout；controller 只有 start 和 status，没有等待 Flow 完成并读取报告。
- rubric 没覆盖的：每个 WriteRecord 的 Step input 携带整页 500 条记录，200 万次写意味着大量 history 放大（容量不评分）。status 在完成后仍能读到两个计数和 Flow 状态，但不是完成输出。
- 第 9 项的“type names”按 Flow 和 Step type 判定；Record/Page/Counts 等数据类型不计。
- 失败原因分类：
  - 第 2 项 `agent-slip`：`dex-sdk/references/core/step.md:165` 明确要求静默 provider 调用的 heartbeat timeout 至少等于 method timeout。另注：core 只说默认值 “short”，`python/primitives.md` 的 StepOptions 段没有重复。
  - 第 8 项 `skill-gap`：skills 没有规定 controller 要取回 Flow 完成输出；`core/self-check.md:19` 只要求定义 typed completion output，`core/client.md:112` 还写 WaitForFlow “not as a business read”，容易让 agent 不用它取报告。规则应放在 `core/client.md` 或 app-builder `references/backend-implementation.md`。

7/9
