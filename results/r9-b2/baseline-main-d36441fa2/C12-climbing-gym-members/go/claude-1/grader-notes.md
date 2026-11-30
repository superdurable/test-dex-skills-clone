# 9c4121bd / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个只有 RPC 的 `GymFlow`；成员目录用 FNV-1a % 1000 分区的 AttributeMap，controller 与 RPC 共用 `CanonicalCard`；按分区 instance 加锁并加载，锁冲突时有界重试，最后返回 `ErrTryAgain`；check-in 日志按 100 条分 chunk，用 `before-N` 固定序号 token 分页，旧页稳定。`go build` 通过。
- 最严重的 Dex 规则问题：`member-partitions` 的写锁只靠每个调用方在 `RPCInvokeOptions.LockAttributeMapInstances` 里自己传，RPC 注册和 Attribute 定义都没有声明锁要求（flow.go:59,137-138）。`dexcli visualize` 因此报 `lock_requirement_not_declared`；以后如果有调用方漏传锁，就会出现无锁的 read-modify-write。不过固定版本 sdk-go v1.45.16 里没有 `WritesRequire*` API，这一版只能这样做，不扣分。
- visualize 判 fail，原因是缺少 `GetDexSummary`/`GetDexDisplay`。需求说了不做 UI，Dex Web 按 skill 属于可选项，所以不在 rubric 里扣分；参考答案注册了这两个空 view RPC。
- rubric 没覆盖到的优点：check-in 带 `ExpectedSeq` 守卫，防止写入没加锁、没加载的 chunk；同一次逻辑 check-in 在重试中沿用同一个 request ID。SDK 文档写明 Worker 错误和锁冲突都不会记录 request ID，所以既能安全重试，又不会重复追加（service.go:242-258）。成员 RPC 能区分重复注册和成员不存在。
- rubric 没覆盖到的缺点：查找和分页用的是 Client `GetAttributes`，没有用读 RPC。这符合 skill 的推荐，但要先 `DescribeFlow` 判断 gym 是否已关闭，多一次往返。`mapError` 没有处理 `GetAttributes` 返回的 `*dex.FlowNotFoundError`（go/error-handling.md:115），因为前面先调了 `requireOpen`，影响很小。所有 check-in 共用一把锁串行执行，高峰时客户端最多重试 80 次后才返回 `ErrTryAgain`；参考答案也是同样的串行设计。
- 本次没有失败项，不需要指出对应的 skill 指导。缺 view RPC 和锁要求警告这两点，可以参考 skill 的 core/testing.md：交付前让用户选择是否跑 `dexcli visualize`，看到警告后再决定怎么处理。
- 9/9
