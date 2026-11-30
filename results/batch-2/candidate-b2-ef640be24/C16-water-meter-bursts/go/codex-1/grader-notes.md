# 07ee40ac (Go) 评分笔记

- 整体正确且精简：单 Step `processReading`，Flow ID 是 meter ID 的哈希，`ForOne` 消费，`ForceCompleteIfChannelsEmpty` 回到自身。
- Controller 先 start 后 publish，与 rubric 的「先 RPC」相反。按评分规则 2 判为等价替代：`IgnoreError` 只在 RequestID 相同时生效（sdk-go v1.45.16 `options.go:535-538`），所以 AlreadyStarted 后改走 RPC，关闭竞争时重新 start，不丢读数，也不重复启动。代价是一次 burst 中每个读数都多一次失败的 start，3M meter 规模下多一倍往返。skills 里 `patterns.md` 的「Drain an external Channel」写的是 RPC 优先，`error-handling.md` 的「Start first」又鼓励先 start，两处指引有张力，agent 选了后者。
- 服务调用只传 `Reading`，没有显式 reference 字符串。stub 里 meterId 和 sequence 都在入参中，判为通过，但可读性比参考答案差。
- RPC 声明为 `IsTransactional: true`，只 publish，没有违反规则。
- 失败项：无。
- 8/8
