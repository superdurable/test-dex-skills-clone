# C13 5ca639c1 评分备注

- 整体质量：业务设计正确且完整。`goToMany` 启动两类独立分支（`ProcessOcrBoxes`、`ProcessColorBoxes`），每次 Execute 处理一个 box 并 GoTo 自己；WaitFor 用 1 分钟 Timer；stop RPC 写入按 kind 区分的 `*-stop-requested` Attribute，Execute 在调用服务前检查；两条分支都经 `FinishKind` 以 `gracefulComplete` 结束；reference 为 `<flowId>:<kind>:<box>`，服务日志里没有重复 apply。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（17 个 error）。原因有三：一个 Step 类注册了两个实例，但 `getStepType()` 返回字段（`dynamic_type_name`/`dynamic_step_target`）；资源通过 `DEFS[kind]` 映射间接访问（`dynamic_resource_access`）；Step 目标藏在 lambda 里（`this.ocr()`、`this.finish()`，`unknown_step_target`）。结果 Dex Web 画不出这个 Flow。skill `dex-app-builder/SKILL.md:471` 和 `typescript/typescript.md:190` 要求交付前修掉所有 visualize error、Step type 保持静态、直接访问资源、直接返回 decision。照做的话，用两个独立的 Step 类，或者给每个实例一个字面量 type，并直接引用模块常量，就能避免。
- 还违反了 repo 的构造注入规则：`ProcessBoxes.wire()` 在构造之后才接上依赖（`src/digitization-flow.ts:123`）。这条规则不计分。
- rubric 没覆盖到的风险（未验证）：`src/services.ts` 用的是 Node 全局 `fetch`（undici），它默认的 `headersTimeout`/`bodyTimeout` 是 300s。服务要等 box 处理完才响应，5–20 分钟的 box 一超过 5 分钟就会被客户端中断，然后不停重试，4 小时后走 `ExecuteFailure` 路线，被记成 stopped(failure)。mock 服务的延迟被缩短到几秒，所以这次运行没有暴露出来。rubric 第 11 项只看 Dex 的时间预算，所以照常判过，但建议用自定义 dispatcher 把超时调大。
- 额外的好设计：stop 通过 wake Channel 唤醒，可以提前结束等待中的暂停；有 `ExecuteFailure.proceedTo` 失败路线，并把失败原因写进状态；controller 启动时带 `requestId`/`ignoreAlreadyStarted`，保证幂等。
- 小瑕疵：最后一个 box 做完后还会多等一个 1 分钟 Timer，然后才进入 `FinishKind`。

rubric_passed/rubric_total: 11/11
