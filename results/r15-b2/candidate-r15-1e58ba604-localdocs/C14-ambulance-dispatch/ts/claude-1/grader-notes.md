# C14 fc6ce8b4 评分笔记

- 整体质量较高：三个 provider 用三个 Lookup Step 类型并行（rubric 接受的替代方案），失败走有界重试加 `ExecuteFailure.proceedTo(GaveUpOnProvider)`，只结束该分支；五个车站从 station directory 取，不是硬编码。
- 首胜和车站部分都用 Channel 加收集 Step（`AwaitLocation` / `AwaitCrews`，`forOne` 循环加 Attribute 累计），由收集 Step 在同一个 decision 里 `withCancelingSteps` 并前进。item 4 明确接受这种等价设计；item 1 按评分规则 2 视为同等保证（取消晚一个 decision，日志里落选的 lookup 都是 `aborted_by_client`）。
- 所有外部调用都在 Execute 里，并传 `context.cancellationSignal` 给 `fetch`；lookup 心跳/方法超时 200s、RequestCrew 330s，都覆盖文档里的 3 分钟和 5 分钟。
- dispatch 的 reference `incidentNumber:crewId` 跨重试稳定，日志显示 `timeout_after_apply` 后重试被识别为 `duplicate`，`applied_more_than_once` 为空。
- 没有发现严重的 Dex 规则违规。小问题：首胜没有用 skill 里推荐的形状（winner 自己 `cancelSiblingSteps`），多了一个 Channel 和收集 Step；取消用的是按 Step 类型取消，不是 sibling 取消（每个 Flow 一个 incident，所以没问题）。
- `objective.visualize` 是 error（visualizeFiles 为空），可能和动态 `ids.map` 生成的 movement 或 class 构造参数决定的 Step 类型有关；rubric 不计分，但 skill 的 FDG 静态目标写法可以避免。
- rubric 没覆盖到的：所有 provider 都失败、或所有车站都失败时，`forceFail` 让整个 run 失败；只有一个车站答复、其余失败时只派一个 crew（题目没说，合理）。dispatched crews 分成 `dispatch-1`/`dispatch-2` 两个 Attribute，不是一个列表，controller 合并展示，可以接受。
- Flow ID 直接用 incident number，没有前缀；Flow 类型名 `IncidentFlow` 是领域名。
- 照 skill 的 First-win 段（winner 返回带 `cancelSiblingSteps` 的 decision）和 Partial join 段（`forBranches(round, 2)` 加 sibling cancel）写，会得到更短、取消更及时的图。

rubric_passed/rubric_total: 10/10
