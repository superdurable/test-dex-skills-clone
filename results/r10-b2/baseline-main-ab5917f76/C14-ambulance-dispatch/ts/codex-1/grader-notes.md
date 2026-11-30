# C14 ambulance dispatch 评分笔记（c541116f）

- 整体质量较高：TypeScript 编译和 `dexcli visualize` 均通过；first-win、失败路由、两站取先、取消其余站点、稳定 dispatch reference、Attribute 读取都正确，fake 服务能演示超时后重复 dispatch 被去重。
- 最严重的 Dex 规则问题：五站并行请求用 Channel `crew-replies` 计数（`forN(2)`）汇合，而不是 Join 的 `fork` / `endBranch` / `forBranches(round, 2)`。skill `channel.md` 和 `patterns.md`（Await parallel Steps、Partial join and reset）明确要求"To join parallel branches, use a Join"。单轮下行为等价，但违反了规则，item 4 判 fail。
- 同样的 Channel 汇合也用在地址 first-win：`GeocodeAddress` 发布到 Channel 后 `deadEnd`，由收集 Step `AcceptLocation` 执行 sibling cancel，比 skill 骨架（winner 自己 `cancelSiblingSteps`）晚一个 decision。取消仍然是即时、持久的，所以 item 1 和 item 3 按替代机制判 pass。
- rubric 没有覆盖的优点：`WithdrawRequests` 用原始 request ID 做有界、幂等的显式撤回，能释放取消提交前已经应答的站点；dispatch 重试耗尽后转到 `RecordUnconfirmedDispatch`，dispatcher 能看到"unconfirmed"，不会重复 dispatch。
- rubric 没有覆盖的缺点：`phase` Attribute 和多个 Channel 让模型比参考答案复杂；全部 provider 失败、dispatch 未确认时用 `forceFail`（未评分）。`withdrawCrew` 接口没有 AbortSignal 参数，在 15s execute timeout 内有界，可接受。
- `RequestCrew` 没有 `ExecuteFailure` 路由，某个站点持续失败会让整个 run 失败；题目说站点从不拒绝，参考答案也这样处理，不扣分。
- 按 skill `patterns.md#partial-join-and-reset` 的取消型 partial join 骨架（Join + `forBranches(round, 2)` + `cancelSiblingSteps(RequestCrew)`）就能避免 item 4 的失败。

9/10
