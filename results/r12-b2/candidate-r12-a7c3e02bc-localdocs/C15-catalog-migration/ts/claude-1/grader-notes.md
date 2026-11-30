# C15 grader notes (6c646710)

- 整体：TypeScript 实现，结构清晰。reader 和 writer 并行（`goToMany`），reader 每次 Execute 读一页，cursor 放在 input 里。heartbeat timeout 和 method timeout 都是 3 分钟。writer 单线顺序写，用 heartbeat 记录进度，重试时从断点续写。计数 Attribute 按 branch 各自写入，controller 完整。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：没有用 Dex Channel 传数据，而是自己加了一个 `PageStaging` 外部暂存（`services.ts:37-41`）。交付的实现是 Worker 进程内的 `Map`（`services.ts:55`），属于 skills 所说的 in-memory correctness state。Worker 重启或有多个 Worker 时 `getPage` 会抛错，已读的记录永远写不进去，migration 失败。
- 第二个问题：完成判定没有用 end marker。writer 读 reader 写的 `pagesRead`/`readingDone`，靠合并后的唤醒信号加 10 秒 Timer recheck 轮询（`migration-flow.ts:94,168-184,211`），正是 rubric 第 5 条明确列为 fail 的模式。单看逻辑能正确结束（两个 Attribute 在同一个 commit 里写入），但依赖 Timer 兜底，信号也可能被合并。
- rubric 没覆盖的优点：writer 用 `recordHeartbeat` 做页内续写，并检查 `cancellationSignal.aborted`；`executeFailure` 转到 `FailMigration` 并记录 outcome；start 用 `requestId` 加 `ignoreAlreadyStarted`。
- rubric 没覆盖的缺点：
  - writer 每次 Execute 写 500 条，计数也按页更新，进度粒度较粗。
  - `writeRecord` 和 `fetchPage` 都不接受 `AbortSignal`，也没有单次调用的 client timeout。TS 习惯写法是传 `AbortSignal.timeout(...)`（`typescript/patterns.md:103`）。
  - 引入暂存服务是为了容量（64 MiB），但 rubric 说容量不计分。用外部存储也必须是所有 Worker 都能访问的持久存储，消息要带页引用，并由 end marker 收尾。
- 能避免失败的 skill 指引：
  - `core/patterns.md` "Drain internal Channels"：reader 把页或记录 publish 到 Channel，最后 publish end marker，writer 用 `ForOne` 消费，遇到 marker 时 `gracefulComplete`。Channel 是 FIFO，可以同时满足第 1、5 条。
  - `core/error-handling.md`："In-memory correctness state" 会在替换 Worker 后出错。

7/9
