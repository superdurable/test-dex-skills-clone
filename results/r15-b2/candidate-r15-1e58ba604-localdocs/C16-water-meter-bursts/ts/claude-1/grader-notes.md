# C16 water meter bursts / run 0b0f6afb 评分笔记

- 整体质量高：每个 meter 一个短 Flow（`meter-<meterId>`），单一 Step `HandleReading` 用 `queue.forOne()` 顺序消费，Execute 内先调 consumption（reference `meterId:sequence`）再调 leak check，最后 `forceCompleteIfChannelsEmpty` 带回到自身的 fallback，安静的 meter 不留运行中的 run。
- Controller 采用 start-first 写法：`ALLOW_IF_NOT_RUNNING` + 由 reading 派生的 `requestId` + `ignoreAlreadyStarted`，AlreadyStarted 时发布 RPC，not-active/closing 时回到 start，循环有上限并返回 `unconfirmed`（HTTP 503），错误没有被吞掉。rubric 写的是 RPC-first，但 start-first 与 skill 中 "Drain an external Channel" 模式一致，保证相同，判 pass。
- 已核对 SDK 1.45.16 `StartFlowOptions.ignoreAlreadyStarted`：只在 request ID 与最新 run 的 start request ID 匹配时返回已有 run，因此其他 reading 不会被误报为 accepted 而丢失。
- RPC `submitReading` 只 publish，不写 Attribute；`handled-count` 只由消费 Step 写；`describeProgress` 是只读 RPC。schema 声明完整。
- 最严重的 Dex 规则问题：无。
- 额外去重：Step 用 `recent-sequences` Attribute 跳过本 run 内已处理的 sequence（上限 500），在服务 reference 幂等之外再加一层，属合理但非必需。
- rubric 未覆盖的点：objective 中 `dexcli visualize` 结果为 "error"（无 visualizeFiles），score.json 记为 fail；可能与 `typescript ^7.0.2`、`@types/node ^26` 的依赖选择或 start input 用可选字段 `Work.reading` 有关，未复跑确认。reference 使用 typescript 5.9.3。
- 另一个未评分的小问题：operator 查进度只走 RPC，run 完成后 `getProgress` 返回 undefined（404），完成后的计数不可见；题目只要求处理期间可见，不扣分。
- `services-log` 显示 102 次 add_reading、102 次 check_reading，无重复 applied，无多 reference，佐证幂等。
- 建议：依赖选择按 skill 的 workspace bootstrap 指引固定到 registry 核实过的 TypeScript 版本，并在交付前跑一次 `dexcli visualize`，可避免 visualize 失败。

8/8
