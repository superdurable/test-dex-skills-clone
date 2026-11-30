# 0f51e104 评分备注

- 整体：设计偏离常规，用 RPC 的 nextSteps/cancelingSteps 推进流程，代码压成长行，可读性差；visualize 因 RPCResult 用展开语法失败 (claim.ts:71)。
- 最严重的 Dex 规则问题：截止逻辑依赖挂钟。WaitFor 用 Date.now() 算 Timer 时长 (claim.ts:24)，RPC 自己按 Date.now() 升级 (claim.ts:65)，升级结果取决于 Worker 时钟。
- 业务规则外移：自动批准阈值由 controller 用 InitialAttribute 预置 (controller.ts:11)，Flow 只按预置值路由，不拥有准入判断。
- 失败项 1、2、10、14：
  - 1/10：遵循 skills `dex-sdk/references/core/flow.md:64`（Flow 拥有准入与编排）即可避免。
  - 2：遵循 `core/patterns.md:519-531`（AnyOf(Channel, Timer)，Execute 显式检查 Timer；反模式含取消其他 Step 的设计）。
  - 14：遵循 `typescript/primitives.md:110-111`（从 flowStartedAt 推导，绝不用 Date.now()）。
- rubric 未覆盖：AwaitDirector 等一个永不发布的 keepOpen Channel 只为占住流程，属技巧性写法；支付重试设计（24h + 恢复 Step 循环）合理。
- 12/16
