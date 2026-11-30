# 04e7f60f / C20-travel-assistant 评分备注

- 总体质量：手写 Flow，设计完整且严谨。长期会话（`travel-<employee>`）、分块 AttributeMap 历史（`current` + 不可变 `c<N>`）、带 `summarizedThrough` 的摘要、模型选择在回合开始时复制、单次请求独立的 `RunWriteTool`（reference = `flowId:requestId`）、事务性 `stopAnswer` 在 `TURN_LOCK` 下只取消无外部副作用的 Step，都符合 Dex 规则。typecheck 通过。
- 最严重的 Dex 规则问题：无评分项失败。`dexcli visualize` 失败（8 个 error）：Step 实例放在 `private readonly steps: Step<any>[]` 数组里再展开给 `otherSteps(...)`（`flow.ts:367-374`），分析器报 `dynamic_step_target`，并认为各 Step 类“没有注册实例”。本 case 不评分 visualize，但这会让 Dex Web 的 Flow 图不可用。
- rubric 未覆盖的不足：
  - `AwaitApproval` 用 `if (!d.approve)` 判断（`flow.ts:269`），jsonCodec 不做校验，原始客户端发送 `"no"` 这类真值字符串也会被当成批准；参考答案只接受字面量 `true`。提供的 controller 只传布尔值，所以判为通过，但这是隐患。
  - 审批用的是单个 Channel，没有按 call ID 建 ChannelMap；靠 RPC 和 Step 在锁内两次比对 requestId 来绑定，Stop 后遗留的决定会在下个回合被丢弃并重新等待。这样是正确的，只是不如 keyed ChannelMap 直接。
  - 发给 booking 的 `request_id` 只是每个会话内的序号（`String(am.seq)`），services 日志里 ann 和 bob 都发了 `request_id "8"`。去重 reference 全局唯一，所以没有重复扣款；但卡账单里的请求 ID 跨员工会重复。参考答案的做法相同。
  - 每个 token 写一条 Stream 消息，4 MiB 容量由所有员工共享，会很快被裁剪（best effort，可以接受）。
  - 优点：`decide` 和 `stopAnswer` 都是事务性 RPC，带 requestId 去重，controller 对 `RpcLockConflictError` 做了重试；回合关闭只发生一次，这一点推理得很严。
- 可避免 visualize 失败的 skill 指引：dex-sdk TypeScript 参考里关于“在 `getSteps` 中静态注册 Step 实例（`StepList.startStep(...).otherSteps(new A(), new B())`），不要通过数组或其他动态方式注册”的要求。

rubric_passed/rubric_total = 10/10
