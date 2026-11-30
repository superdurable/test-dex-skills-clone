# ebf40fc4 grader notes (TypeScript)

- 业务和 Dex 规则都正确：与 reference 同构（Join fork、单 token、纯交接、各阶段独立 2 次重试并路由到 `RecordFailure`，withdrawn 在 Compute 的同一个 Execute 里归还 token）。
- visualize 警告 `unreachable_step: RecordApprovalFailure`：运行时 `CheckApproval` 通过共享 helper `stageOptions(RecordApprovalFailure, ...)` 确实路由到它（revision.ts:11, 34）。这是 analyzer 不跟踪 helper 参数的限制（reference SOURCES.md 对 Go analyzer 记录了同类现象），属于工具问题，不影响 rubric。
- 代码可读性差：每个 Step 压缩成一两行、单空格缩进、Step 顺序声明全写在一行。
- 弱点（rubric 未扣分）：不传 flow ID 时用随机 UUID，失去按轮次去重；error-handling.md "Derive the Flow ID from the logical operation or resource" 已写明。默认服务地址 `localhost:8080` 也不是 dexcli dev 的默认地址。
- 没有发现 Dex 规则违规。无失败项。

rubric_passed/rubric_total: 14/14
