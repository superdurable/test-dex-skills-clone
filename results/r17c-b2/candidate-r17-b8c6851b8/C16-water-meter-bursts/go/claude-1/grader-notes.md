# C16 d14ca8ea 评分笔记

- 整体质量：设计正确且简洁。每个 meter 一个 Flow（`meter-<id>`），一个 Channel 一个消费 Step，`ForceCompleteIfChannelsEmpty` 带回到自身的 fallback，两个服务调用都在 Execute，reference 为 `meterId:sequence`，done 计数 Attribute 由 Step 写、Client 读。
- controller 用的是"先 start、AlreadyStarted 再调 RPC"的顺序，而不是 rubric 写的"先 RPC、not running 再 start"。核对已发布 SDK v1.45.17 `options.go:419`：`IgnoreError` 只在 RequestID 匹配时返回已有 run，因此不会把别的 reading 的 start 误判为成功；配合 `IDReuseAllowIfNotRunning` 和 RPC not-active/closing 时重试 start，保证与参考一致，判为等价替代方案通过。
- 代价（rubric 未覆盖）：burst 中每条 reading 都先打一次必然失败的 StartFlow，多一次往返；把 `RPCLockConflictError` 当作"run 已关闭"处理不准确（该 RPC 没有锁），但无害。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败。`meter/flow.go:75` 的 `// dex:group Readings` 不是 `name:value` 格式，且 Flow 没有定义 `GetDexDisplay` / `GetDexSummary`。rubric 不评分，但 skill `dex-app-builder/references/go/go.md`、`fdg-authoring.md` 和 `core/cli.md` 要求每个 Step 有合法的 `dex:group` 与 `dex:explanation`，畸形指令是阻塞性 analyzer 错误；照 `fdg-authoring.md:48` 的 `// dex:group group-id:... group-label:"..."` 写法和 `dex-web-v2.md` 的 view RPC 要求即可避免。
- 其他 rubric 未覆盖的小点：RPC 没有任何输入校验（空 meter ID、负体积）；`last-sequence`、`leaks-suspected` 两个额外 Attribute 也都声明在 schema 中，属于好的做法。
- 服务日志：400 次请求，consumption 200 次 applied，无重复生效、无多 reference 情况。

8/8
