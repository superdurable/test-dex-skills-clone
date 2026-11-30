# C6-print-order / 98582f53 评分说明

- 总体：质量高。Join fork + `go_to_many` 每张照片一个分支（`src/flow.rs:67-87`），`for_all_branches` 等全部分支，`end_branch` 每个分支只报一次结果，`PackOrder` 汇总后 `graceful_complete`。compile 和 visualize 都通过。
- 重试：`RenderPhoto` 设了 1 小时 `total_duration`、600s method timeout 和 660s heartbeat timeout，符合 skill 中 "Long-running Steps set their time budget" 的要求。
- 最严重的 Dex 规则问题：没有违反规则的地方。较弱的一点是状态推断：controller 只看 `packing-summary` Attribute 是否存在（`src/main.rs:91-99`），没有 describe 运行。所以 Flow 失败或被终止时仍显示 "rendering"。这里按 rubric 的 Attribute 替代方案判为通过。
- rubric 没覆盖的问题（负面）：重试耗尽后转到 `RenderExhausted`，它返回 `dead_end`（`src/flow.rs:120-127`）。这样订单会永远停在 rendering，没有告警，也没有操作员恢复入口（RPC 或状态标记）；README 虽然写明了，但 staff 看不出订单已卡住。
- rubric 没覆盖的问题（正面）：controller 校验 1-200 张照片和非空字段，用 SHA-256 请求内容作 `request_id`，并设 `IdReusePolicy::Disallow`；README 说明了真实渲染服务需要的幂等键（order ID + line）。
- 小瑕疵：`RenderInput` 带了 `order_id`，只用来当幂等键，体积仍有界；`Order` 字段叫 `order_id`，不叫 order number，不影响结果。
- 失败项：无。
- 11/11
