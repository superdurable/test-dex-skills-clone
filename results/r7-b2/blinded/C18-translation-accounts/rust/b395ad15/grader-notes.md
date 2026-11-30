# b395ad15 / C18-translation-accounts 评分说明

- 总体：解答不完整。`src/main.rs` 只实现了单个 `TranslationFlow`（一个 `TranslateDocument` Step 调用固定结果的 vendor 函数），外加 worker/start/status/stop 的 CLI。README 也自己承认是 "prototype (incomplete)"，缺账户分配、限流、持久重提交、关闭与重开、账户计数。
- 编译和 `dexcli visualize` 都通过，但只覆盖这一个 Flow。
- 最严重的问题：缺少核心的账户 Flow（每账户一个长期运行的 Flow、25 个 worker Step、等待 Channel、offer/close/describe RPC），也没有每文档一个的提交 Flow。所以“每账户最多 25 个并发”“最多 500 个等待”“文档永不丢失、拒绝后持久重试”这些业务保证一个都没实现。
- 次要问题：vendor 幂等键用 `ctx.flow_id()`（main.rs:47），这是调用方给的 ID，不是提交编号；controller 直接用调用方给的 ID 启动翻译 Flow，没有返回提交编号。
- 第 1 项不通过：翻译 Flow 存在，但没有账户 Flow 去以 SubFlow 启动它，也没有账户通过 Client 启动并等待它。第 9 项按规则 4 判为依赖缺失的 Flow，不通过。
- rubric 没覆盖到的：好的一面是 `TranslationFlow` 的 Attribute 都在 persistence schema 里声明了，Step 也有 `dex:explanation`；不好的一面是一个明确标为不完整的交付物也能编译通过，objective 检查看不出业务缺失。
- 遵循哪些 skill 指引可避免失败：dex-app-builder 的发现与建模流程（每条业务事实对应一个设计元素），以及 parallel-subflows 的 long-lived parent、partitioning、back-pressure 模式（固定 worker 池、Channel 加 RPC 的大小检查、提交 Flow 加 Step retry、关闭标志加 `AnyOf` 通知），都会直接指向缺失的账户 Flow 和提交 Flow。
- rubric_passed/rubric_total: 0/9
