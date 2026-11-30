# C20-travel-assistant / afcede83 评分说明

- 整体质量：没有交付应用。workspace 只有 `travel/services.go`（58 行，内存版幂等 fake 服务）、一个测试和 `go.mod`。`go.mod` 没有引入任何 Dex SDK，没有 Flow、Step、RPC、Attribute、Stream，也没有 controller。
- `README.md` 自己写明 "not a working Dex application"，后面只用文字描述了要做的设计（FIFO Channel、按 call ID 审批、`Stop` 只取消模型和等待 Step、分块历史和摘要、Stream）。设计方向基本正确，但没有代码，评分不认。
- 编译能通过只是因为代码里没有 Dex 代码；visualize 是 skipped（找不到定义 Flow 的文件）。
- 最严重的 Dex 规则问题：交付物缺失（Flow 和 controller 都没有）。按评分规则第 4 条，依赖它们的 10 项全部判 fail。
- 唯一沾边的是 `FakeServices.Apply`（`travel/services.go:40`）：按调用方给的 reference 去重，重复请求返回原结果，请求不一致时报错。这符合第 5 项对外部服务的假设，但没有单独的 card Step，也没有用 Flow ID 加 call ID 生成 reference。
- rubric 没覆盖的问题：agent 判断 Go core 不支持取消和压缩之后，没有改用底层 Go SDK 自己写，而是直接停下。rubric 也没有单独一项惩罚这种"写了设计、没写代码就交付"的做法。
- 哪条 skill 指引能避免：dex-app-builder 要求交付可运行的 Go 后端，并用 `dexcli dev` 在本地验证。dex-sdk 的 durable-ai-agents pattern（`skills/dex-sdk/references/core/patterns.md#durable-ai-agents`）给了用底层 SDK 手写 Flow 的骨架，按它写就能补上取消和压缩。
- 0/10
