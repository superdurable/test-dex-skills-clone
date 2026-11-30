# 8e5409b5 grader notes

- 总体：主体结构正确（Join fork、end_branch、for_all_branches、一小时重试、状态 Attribute），代码精简，controller 分 worker/start/read 三个命令。
- 最严重的 Dex 规则违反：失败路由 `RenderFailed`（lib.rs:136）只返回 `dead_end()`，不调用 `end_branch`。某张照片重试耗尽后该分支不报告结果，`Pack` 永远等待，run 永远不关闭，员工一直读到 "rendering"，而实际上已没有任何照片在渲染。README 承认需要人工介入。
- 避免方法：`dex-sdk/references/core/patterns.md:111`、`:499`，"Each branch reports exactly one result per round, on every exit path ... and the failure recovery route"。
- 第 11 项：Step 类型 `Start`（lib.rs:59）是通用名；同 case 其他解答用了 `ReceiveOrder`、`StartOrder`、`StartRenderingOrder`。`Render`、`Pack`、`RenderFailed` 是领域名，`OrderFlow` 是 skill 自己的示例名，不扣分。依据 `dex-sdk/SKILL.md:115` 的 Names 规则。
- `dexcli visualize` 失败：四个 Step 都缺 `dex:group` / `dex:explanation`（见 `dex-app-builder/references/fdg-authoring.md` "Step groups and explanations"）；rubric 不计分。
- rubric 漏掉的：重试耗尽后的业务结果没有计分项，本解答因此只在第 4 项被扣。
- 9/11
