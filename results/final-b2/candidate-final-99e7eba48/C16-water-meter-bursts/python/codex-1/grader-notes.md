# 649870e0 (Python) grader notes

- 整体质量差：选了"一 reading 一 Flow"，把排序、接受、done 计数全放进 controller 的 SQLite `readings` 表和内存里的每 meter asyncio drain task。Dex 只承担两步调用。
- 最严重的 Dex 规则违规：用本地 SQLite 表做 admission/排序/去重（outbox），违反 `dex-sdk/references/core/patterns.md:63` "Never add a table, row, outbox ... to deduplicate or serialize starts"。另外 drain task 在 Flow 失败时直接 `return`（controller.py:59-61），该 meter 后续 reading 直到进程重启都不再处理。
- 业务上"安静 meter 不留东西"在 Dex 侧成立，但 controller 进程成了单点状态持有者（fcntl 锁 + 本地文件），3M meter 下不可水平扩展。
- item 1 失败 — `skill-gap`：`dex-app-builder/SKILL.md` "Match the business shape to a pattern" 表没有"突发外部消息、每实体短 Flow、按序处理"这一行，未路由到 `patterns.md#drain-an-external-channel`（该模式只在 patterns.md:43 的内部表里）。
- item 2 失败 — `skill-gap`：同上根因，缺少每 meter Flow 和 Channel，无法使用 ForceCompleteIfChannelsEmpty。
- item 4 失败 — `agent-slip`：patterns.md:63 和 error-handling.md:76 明确禁止用表来串行化/去重 start；drain 模式 controller（patterns.md:510-513）给出 RPC-first + start 的做法。
- item 6 失败 — `skill-gap`：同 item 1 根因，每 reading 一个 Flow 导致 meter 级计数只能放在 Dex 外。
- item 7 失败 — `skill-gap`：同 item 1 根因，无 publish RPC/Channel。
- 建议：app-builder 路由表加一行 "Bursty messages per entity, handled in order, nothing open when quiet -> Drain an external Channel"。

3/8
