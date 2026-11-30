# 4b5ca39c / C20-travel-assistant 评分备注

- 总体质量高：手写 Go Flow（sdk-go v1.45.16），编译通过，visualize 通过（两个 warning：`turn` 未声明 lock requirement、`resolveStopped` 只由 RPC 到达，均不影响正确性）。一个员工一个长期 Flow，历史按 50 条一块存进 AttributeMap（`current` + 不可变归档块），分页每次只读一块；模型输入是 `summary` + `recent-messages`，summary 带 `ThroughSeq`。
- 审批绑定 `ActionID` + `Digest`，在 `turn` lock 下只能改一次状态；`performAction` 独立 Step，reference 由 FlowID + turn + action 序号派生，重试复用，重试耗尽进 `actionUnconfirmed`，不会换 reference 重订。
- 最严重的 Dex 规则问题（item 7 失败）：Stop 发生在等待审批时，`resolveStopped`（flow.go:697-716）只写一条 stopped 提示，没有给 `commitAnswer` 已写入历史的 book/cancel tool call 写 canceled tool result。这个从没开始的调用没有被记成 canceled，下一轮模型输入里留着一个没有结果的 tool call（真实模型 API 会拒绝这种输入）。
- 其他 Stop 行为正确：`StopAnswer` 持 `turn` lock，只取消 `generateAnswer` / `awaitApproval`，执行中的预订只标 `Stopped`，由 `recordActionResult` 保存结果后关闭 turn；没有用 `StopFlow`。
- rubric 没覆盖的问题：`generateAnswer` 重试 3 次、`compactContext` 没有 failure route，模型或 summarizer 持续故障会让这个要跑好几年的 Flow 直接失败；booking reference 把 sha256 截到 48 bit，跨全公司长期使用有极小的碰撞概率，直接用 action ID 更稳。
- rubric 没覆盖的优点：审批 RPC 用 digest 校验确切请求，重复点击用 RequestID 去重；`FL-TIMEOUT` / `FL-SOLDOUT` fake 覆盖了超时后已订和永久拒绝两条路径。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 第 1080 和 1093 行的 checklist（turn 停止时，关闭 Step 要给每个还没有结果的 tool call 写 canceled 结果，避免 dangling tool call）。

rubric_passed/rubric_total: 9/10
