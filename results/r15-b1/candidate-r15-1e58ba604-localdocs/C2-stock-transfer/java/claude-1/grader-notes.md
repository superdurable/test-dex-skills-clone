# dafc88e8 评分笔记（C2-stock-transfer，Java）

- 整体质量高：CheckStock 先查库存，四个阶段各一个 Step，各自 1 小时 retry 并 `onExecuteFailureProceedTo(BeginRollback)`，Rollback 按逆序用原 reference 撤销、1 天 retry、`forceFail`；reference 为 `transferId:<op>`，稳定且互不相同，services-summary 无重复应用。
- 状态：start 时用 `addAttribute` 设 `IN_PROGRESS`，Step 设 `COMPLETED/REFUSED/FAILED`，refused 与 failed 可区分；controller 用 `getAttributes` 读取，另有只读 `@RPC getTransfer`。
- 最严重的 Dex 规则问题：objective visualize 失败（32 个 error）。原因：execute 定义在抽象基类 `Base` 中（`step_handler_not_in_file`），failure route 目标通过参数变量传入 `stageOptions(Class)`（`dynamic_step_target`），且所有 Step 缺少 `dex:group`/`dex:explanation` 指令。运行时行为正确，但 Dex Web/analyzer 无法渲染 Flow 图。
- rubric 未覆盖的点：retry 总时长由环境变量 `STAGE_RETRY_SECONDS` 在 `getStepOptions` 中读取（默认 3600），属于测试旋钮，不涉及时钟或随机，但让 Flow 定义依赖 Worker 环境，评为通过并记录。
- rubric 未覆盖的点（正面）：start 带 `requestId("start-"+id)` 与 `ignoreAlreadyStarted(true)`，重复请求不会重复启动；校验非法请求也走 REFUSED；CheckStock 1 小时仍不可用时走 FailNoChange（FAILED，未改动任何东西），处理合理。
- 次要：Rollback 在一个 Execute 内做四个撤销，retry 会重复已成功的撤销，但每个撤销有稳定 reference，服务端视为同一操作，安全（rubric 允许）。
- 可避免 visualize 失败的 skill 指引：`dex-app-builder/references/java/java.md` 的 Dex Web metadata 检查项（每个本地 Step 类一行 `dex:group` 与一行 `dex:explanation`），以及 `references/core/cli.md` 关于 analyzer 只读源码、directive 缺失是阻断错误的说明；在 transition 中直接写 Step class literal、在每个 Step 类内定义 execute 即可通过。

rubric_passed/rubric_total: 14/14
