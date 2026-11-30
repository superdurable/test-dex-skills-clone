# 273cdf32 (TypeScript) 评分笔记

- 整体设计正确且严谨：`goToMany` 同时启动 reader 和 writer；游标和页号在 input；一个 Channel、一个 `forOne` writer，而且校验页号顺序；writer 用 heartbeat checkpoint 续写；读写都有 failure route；controller 有 start、progress 和 `waitForFlow` 报告。
- 最严重的问题：export Step 设了 `executeMethodTimeoutMs` 105s 和 90s 的 AbortSignal，但没设 `heartbeatTimeoutMs`，所以用默认一分钟。TS SDK 1.45.16 的 `step.d.ts` 写明 "defaults to one minute"，并要求对超过一分钟不出声的调用调大它。一页最多一分钟，期间不发 heartbeat，慢页会被判 heartbeat 超时并重试。
- writer 设了 `heartbeatTimeoutMs` 2 分钟，说明 agent 知道这个选项，只是 reader 漏了。和 Python 的 b8cc3b07 是同一种失误。
- 结束标志在最后一页上（`lastPage`），属于接受的替代方案。
- rubric 没覆盖的问题：`package.json` 依赖 `typescript ^7.0.2` 和 `@types/node ^26.6.7`，用的是 caret 范围，没有固定版本。compile 用的是 harness 的 TypeScript。
- 失败原因分类：
  - item 2: `agent-slip`。`dex-sdk/SKILL.md:142` 和 `dex-sdk/references/typescript/primitives.md:204` 要求把 `heartbeatTimeoutMs` 设成不小于该调用的 `executeMethodTimeoutMs`，或者用短调用循环发 heartbeat。agent 设了 105s 的 method timeout，却没设 heartbeat timeout。
  - 附注：skill 的触发措辞是 "silent for minutes"，对"最多一分钟"的调用可能不够醒目。

rubric_passed/rubric_total: 8/9
