# 32e4d6a1 / C2-stock-transfer 评分说明

- 整体质量高：CheckStock 先只读检查库存，四个阶段各自一个 Step，每个 Step 有 1 小时 `totalDuration` 和 `onExecuteFailureProceedTo(BeginReversal)`；ReverseTransfer 用 1 天 retry，耗尽后走 RecordUnconfirmedReversal 标记 failed + `reversal: unconfirmed`。编译和 `dexcli visualize` 都通过（仅 `transfer-request` 的 unused_resource warning）。
- 引用 `warehouse-transfer-<transferId>-<stage>` 与 `<original>-reversal` 稳定且每个操作不同；services-summary 显示没有重复 apply，也没有一个业务键对应多个 reference。
- 回滚依据 `transfer-state.stage` 记录到达的阶段，并包含失败的那个阶段（可能 timeout_after_apply 已生效），未生效的 reversal 由服务端 no-op，设计正确。
- 最值得注意的问题（不判失败）：ReverseTransfer 在某个 undo 暂时失败时 `continue` 继续执行更早阶段的 undo（TransferFlow.java:284-285），下一次 attempt 才重试失败的那个，所以在部分失败时不严格逆序，期间可能短暂出现源仓已加回、目的仓尚未扣回的状态。最终状态正确，业务要求（恢复原状）满足，因此第 5 条按通过处理。
- heartbeat 用来记录剩余 undo 列表（`recordHeartbeat`/`getLastHeartbeatValue`），即使 heartbeat 值丢失也会全部重做，靠 reference 去重，安全。
- 库存检查本身 1 小时重试后走 RecordStockCheckFailure 标记 failed（而非 refused），区分合理；rubric 未覆盖这条。
- 控制器用调用方提供的 UUID 作为 transferId，`IdReusePolicy.DISALLOW` 加 FlowAlreadyStartedException 比对详情，实现了重复提交去重和冲突 409，超出 rubric 要求。
- rubric 未检查：回滚在部分失败下的严格顺序；HTTP 超时 10s 小于 method timeout 15s，避免 attempt 被截断后调用仍在飞，这点做得好。README 也明确写出服务端缺少 late-write fencing 的残余风险，与 skill（dex-app-builder SKILL.md:88，取消是协作式的，补偿开始后旧 attempt 仍可能完成外部调用）一致。
- 若要严格逆序，按 reference 的做法让第一个失败的 undo 直接抛出、下次 attempt 从头按逆序重试即可（reference 依赖去重保证重复调用安全）。

14/14
