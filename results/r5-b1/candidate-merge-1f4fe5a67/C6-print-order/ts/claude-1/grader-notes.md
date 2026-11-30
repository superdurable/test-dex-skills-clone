# f3ece4cb grader notes (C6-print-order, ts)

- 总体：并行核心正确（Join fork + endBranch + forAllBranches，branch 输入有界，时间预算 10 min/10 min/1 h 完整，per-photo AttributeMap 按 key 写不冲突）。
- rubric 未覆盖（坏）：自创了题目没有的业务——重试一小时耗尽后照片进入 AwaitRenderRetryRequest，等待 staff 通过 RPC requestPhotoRenderRetry 手动重试。题目没有 user action，rubric item 8 也写明不期望 RPC。结果是失败照片会让订单无限期停在 rendering（getOrder 不暴露 needs-retry），而不是以失败结束。不扣分，但这是越权的产品决策。
- rubric 未覆盖：ChannelMap 消息可以在照片并不需要重试时提前发布，之后会被意外消费。
- rubric 未覆盖：validatePrintOrder（order-flow.ts:72-74）拒绝重复的 photo ID，而题目没说同一订单内 photo ID 唯一；AwaitAllRenders 按 photoId 建 Map（:209-212）也依赖这个自加假设。按"合理解读"处理，不计分。
- rubric 未覆盖：Worker 未设 pull.maxConcurrentTasks，TypeScript SDK 默认 100（origin/main 3addc9553 sdk-typescript/src/pull-slot-streams.ts:183），200 张照片的订单在单个 Worker 上无法全部同时渲染；属部署容量。
- rubric_passed/rubric_total: 11/11
