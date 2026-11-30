# 58a16ac3 / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 Flow（Flow ID = meterId），单一 Channel `readings` 只由 `ReceiveReading` 用 `forOne()` 消费，`RecordConsumption` -> `CheckLeak` 串行，`CheckLeak` 用 `forceCompleteIfChannelsEmpty` 原子关闭并回退到 `ReceiveReading`；compile 和 visualize 均通过、无诊断。
- controller 采用 skill「Drain an external Channel」骨架的 start-first 写法（`ALLOW_IF_NOT_RUNNING` + `start:<meter>:<seq>` Request ID + `ignoreAlreadyStarted`，AlreadyStarted 时 publish，not-active/closing 时重新 start，5 轮后返回 `unconfirmed`），与 rubric 写的 RPC-first 机制不同，但保证相同，判为通过。
- 已核对 SDK 1.45.16 文档：`ignoreAlreadyStarted` 只在 Request ID 与现有 run 的匹配时生效，不同读数的 start 仍抛 `FlowAlreadyStartedError`，所以 run 活跃时读数不会被误判为已接受而丢失。
- 未发现 Dex 规则违规。RPC 只 publish，计数 Attribute 只由 Step 写，persistence schema 完整。
- rubric 未覆盖的优点：`getProgress` 在 run 关闭后回退读保留的 Attribute；两个服务调用各自成 Step，有独立 checkpoint 与重试；publish RPC 也带 Request ID。
- rubric 未覆盖的小问题：demo 默认 server 地址 `localhost:7233`（不是 Dex 默认 8801，需靠 `DEX_SERVER` 覆盖）；workspace 留有 `.dex-state/`、`.dex-dev.pid` 等运行残留；7 天的 Execute 重试预算偏长，但有说明理由。
- 没有失败项，所以不需要额外的 skill 指导。

8/8
