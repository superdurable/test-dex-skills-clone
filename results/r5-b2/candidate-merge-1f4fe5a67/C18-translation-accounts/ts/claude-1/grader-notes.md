整体：质量较高，结构清晰。与 d25a5aef 同类设计：顶层 TranslationJobFlow（ID 即提交号）自己向账户申请名额；账户 Flow 用锁保护的 waiting/running 列表加 grant 通道、release 通道、10 分钟 reconcile，作业侧也每 10 分钟核对自己是否仍在账户中，丢失的 grant 或关闭时被清空的等待都能自愈。
最严重的问题：关闭语义被改写为“任何 offer 都会把 closing 的账户重新打开”（src/vendor-account-flow.ts:292），关闭期间新文档会让调度恢复，违反“no new translation starts on it, running ones finish, and then it shuts down”。
rubric 漏掉的点：关闭结束时等待列表被清空，作业最长 10 分钟后才发现并重投（不丢，但有延迟）；Worker 在 Client holder 设置前已启动（src/controller.ts:59-67），早期 Step 会因 holder 未就绪而重试。
- item 4 失败：`agent-slip`。skills Long-lived parent 骨架写明 sendRequest 在 intakeClosed 时 return false，并说明“An admission RPC that sees the intake closed rejects the request, so the caller can resubmit to a new parent run”（dex-app-builder/references/core/patterns.md:220-231）。
8/9
