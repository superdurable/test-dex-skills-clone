# 6542db9d / C16-water-meter-bursts 评分说明

- 整体：设计正确、简洁。每个 meter 一个 Flow（Flow ID = meter ID）；start input 作为第一条 reading，之后由唯一的 consumer `TakeNextReading` 用 `for_one` 取 Channel；`AddConsumption` -> `CheckLeak` 两次服务调用都在 Execute 里；最后用 `force_complete_if_channels_empty` 原子关闭，fallback 回到 consumer。consumption reference 是 `meter_id:sequence`。services-log 里的 demo 每条 reading 发两次，结果 50 次 applied，没有重复。
- controller 先 start，再走 RPC（`ALLOW_IF_NOT_RUNNING` + `request_id=start:<key>` + `ignore_already_started`；AlreadyStarted 时 publish；not-active/closing 时重新 start）。rubric 第 4 条写的是先 RPC，但这个顺序和 skill 的 "Drain an external Channel" controller 一致，保证相同，所以判通过。
- 最严重的 Dex 规则问题（rubric 没计分）：3 个 Step 都缺 `# dex:group` 和 `# dex:explanation` 指令，`dexcli visualize` 报 6 个 error（`v2_step_group`、`v2_step_explanation`），objective visualize 失败。照 `dex-app-builder/references/python/python.md` 和 `fdg-authoring.md` 的 FDG 指令示例写就能避免。
- objective compile 失败的原因是没有 `pyproject.toml` 或 `requirements.txt`，没声明 `httpx` 依赖，harness 只装了 dex-python-sdk，`import meter_flow` 就失败了。按 dex-app-builder SKILL.md 先建好项目 manifest 的要求做就能避免。代码本身在 agent 的环境里能跑通（services-log 里有 100 次请求）。
- rubric 没覆盖的小问题：RPC 不校验输入（比如空 meter ID、负 volume），rubric 不扣分；额外加了 `leaks-suspected` 计数，有用但不是必需的；controller 每条 burst reading 都会先试一次 start，多花一次调用，正确性不受影响。
- rubric 没覆盖的好处：RPC 也带了 request ID（`publish:<key>`），run 还在运行时，同一条 reading 重发会被 RPC 去重；demo 里同时并发发重复 reading，覆盖了 race。

rubric_passed/rubric_total: 8/8
