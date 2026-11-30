# C15-catalog-migration / 93b0d212 评分笔记

- 总体：结构清楚，和参考答案基本同构（`GoToMany` 起 reader 与 writer 两个分支，Channel `pages` 加 `forOne`，每次 Execute 读一页、cursor 放在 input 里，最后一页消息带 `last` 标志作为结束标记，writer 收到后 `gracefulComplete` 输出两个计数）。调用真实的 provided services，`cancellationSignal` 一路传到 `fetch`，timeout 和 retry 都有上限。
- 最严重的问题在第 1 项：`ReadPage.waitFor` 在 reader 领先 100 页后用 2s Timer 暂停读取（`migration-flow.ts:59-60`）。写一页约 25-500s，读一页 1s-1min；200 万条规模下，读完的时间被拖到接近写完的时间，违背 "旧系统定期关停，读取必须尽早完成" 这一核心业务要求。测试只有 3 页，限速不会触发，log 不能证明它无害。
- 这个限速是为了控制 64 MiB active state 预算。skills 的 Default limits 表确实列了 back pressure，但同一行也给出了 "数据放外部存储、Flow 只持有引用" 的做法。rubric 认可的容量做法（提高 limit，或外部存储页）都不会让读取变慢。按 dex-app-builder 的做法，先确认业务约束（读取不能等写入），再选容量方案，就能避免这个问题。
- 次要：限速期间 reader 每 2s 跑一次 Timer 循环，长时间运行会产生大量 Step 执行；written 计数按页（500 条）更新，粒度粗但可以接受；`readFinished` 用 string Attribute，可以用 bool codec。
- Objective：`job.json` 里 visualize 记为 error（analyzer 找不到 typescript）。我在 scratchpad 副本里 `npm ci` 后重跑，结果 `valid: false`：三个 Step 都缺 `dex:explanation` 和 `dex:group`（`v2_step_explanation`、`v2_step_group`），所以记为 fail。`references/typescript/typescript.md` 和 `references/fdg-authoring.md` 的 FDG 2.0 指令要求能避免这个问题。它不影响 rubric 分数。
- rubric 没覆盖的点：不扣分的 back pressure 和真正的容量方案之间没有区分，第 1 项只写了 "reading waits for writing"，没有明确说部分限速也算失败。controller 用 `requestId` 加 `ignoreAlreadyStarted` 保证重复启动幂等，这是加分点，rubric 没有计。

8/9
