# f1d827e7 评分笔记（TypeScript）

- 整体质量：中上。Flow 设计正确：Join fork、每张照片独立重试一小时、耗尽后 RecordRenderFailure 仍 endBranch、汇总后失败则 forceFail，状态与汇总存 Attribute，visualize 无诊断。
- 最严重的 Dex 规则问题：controller 用只读 RPC `getOrderState` 读取两个已存储的 Attribute（src/controller.ts:22），而不是 Client Attribute 读或 describe/wait 结果。读状态因此依赖 Worker 在线，且多出无必要的 RPC 面。
- 其他：额外加了 GetDexSummary / GetDexDisplay RPC 和 `dex:field` 指令（Go-only 的管理元数据），对本需求无用；失败路径 forceFail 前没有写 packing-summary，员工看不到逐张结果；persistence schema 列的是 `photoRendered.channelMap`，SDK 说明等价，但与常规写法不同。
- rubric 未覆盖：多余 RPC 的维护成本。
- 可避免的失败：dex-sdk SKILL.md 与 core/attribute.md："Read stored Attributes with the Client Attribute read, and use a read-only RPC when the read needs Flow code, pending messages, or a whole AttributeMap." 按此用 `client.getAttributes` 即可通过 item 8。

10/11
