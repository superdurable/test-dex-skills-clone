# 9530254e grader notes (C13, TypeScript)

- 整体：拓扑正确。Join fork 两条 lane，ReserveX 准入 Step 与 stop RPC 共用 lock，box Step 处理一个 box，PauseX 用 Timer 60s 或 stop Channel。CompleteDigitization 等两边。
- 设计瑕疵：RecognizeBox/CorrectBox 的 WaitFor 放了 5 分钟 `WORK_MS` Timer 来"模拟服务耗时"，把假的业务时长写进了 Flow；生产中会每个 box 多等 5 分钟。README 说"For a real service, replace the simulation"。
- 最严重问题（第 5 项 fail）：真实服务调用会放在 box Step 的 Execute，但该 Step 用默认 StepOptions；TS SDK `step.d.ts` 说明 heartbeat timeout "defaults to one minute ... Raise this interval for healthy external calls that can remain silent longer than one minute"。5-20 分钟的静默调用每次都会超时重试，box 做不完。README 写 "The defaults apply to short methods"，把问题推给以后。三种语言同一标准。
- Item 5 cause: agent-slip — SKILLS_DIR/dex-app-builder/SKILL.md:251 "Long-running Steps set their time budget"，references/core/step.md:144-155 Time bounds 已写明。
- 代码风格：单行压缩、短字段名（ro、o、po），可读性差；Attribute 名 camelCase，未评分。
- 每个 CLI 命令都启动 Worker，可用但多余。
- rubric 遗漏：未评"把模拟耗时写进 Flow"和 long-running timeout。

rubric_passed/rubric_total: 9/10
