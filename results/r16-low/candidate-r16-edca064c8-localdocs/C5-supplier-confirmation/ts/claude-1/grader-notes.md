# f485aa16 / C5-supplier-confirmation 评分说明

- 整体质量：高。设计是标准的 deferred choice：一个 `AwaitSupplierAnswer` Step 用 `Wait.anyOf` 等 48h Timer、confirm、decline、buyer cancel 四个 Condition；Execute 用 `hasTimerFired()` 和各 Channel 的 results 分支；fulfilment 只在 confirmed 分支的 `HandOverToFulfilment` Execute 里调用，用 PO 号作稳定 key；服务日志显示 A1 只 applied 一次。
- 确认优先：按 rubric 4 定义 (b)，confirm Channel 在 decline 前声明，同类 Condition 按声明顺序选；RPC 在 `outcome.lock()` 下只检查 pending 再 publish，不写 outcome，结果由 Execute 写，迟到的回答被拒绝。
- 最严重的 Dex 规则问题：objective `dexcli visualize` 失败（job.json 记为 error，原因是 workspace 没有 node_modules；我在 scratchpad 副本里装好依赖后重跑，仍报 `v2_indexed_attribute`：indexed Attribute `outcome` 缺少 `dex:indexed-attribute` directive）。rubric 不计这一项。
- 其他小问题（rubric 未覆盖）：`package.json` 里 `@superdurable/dex` 写成 `"*"`，没有固定版本；Timer 时长可以用环境变量 `PO_ANSWER_WINDOW_MS` 覆盖，默认是 48h，不依赖时钟，但不同 Worker 配置不同会改变 deadline，只作记录。
- `outcome` 在 fulfilment 完成前就是 `confirmed`，README 写明了这一点；fulfilment 失败没有 failure route，靠 Dex 默认重试，这个 case 可以接受。
- rubric 漏掉的点：没有检查 FDG 2.0 directive（indexed Attribute directive），也没有检查依赖版本是否固定。
- 可以避免问题的 skill 指引：按 FDG 2.0 规则给每个 indexed Attribute 声明 `dex:indexed-attribute`，交付前在装好依赖的项目里跑 `dexcli visualize --schema-version 2.0` 并看到 `valid: true`；依赖按 registry 固定到确切版本。

13/13
