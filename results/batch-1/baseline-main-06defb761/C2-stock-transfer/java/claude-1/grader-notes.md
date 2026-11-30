# c9d7886b grader notes

- 整体质量：很好。Step 都用领域名命名，四个 stage 各自 1 小时 retry，统一 proceed 到 `ReverseTransfer`（1 天 retry，再失败进 `MarkReversalIncomplete`）。用 `reached-stage` Attribute 记录已经发出的 stage，从最新的开始倒序撤销，正在执行的那个不确定 stage 也会撤销。reference 是 `transferId:operation`，撤销用 `...:reverse`。controller 在 start 时设好初始状态，并用确定性的 requestId 去重。compile 通过，visualize 不通过。
- 没发现 Dex 规则违反。visualize 失败是因为没写 `dex:group`/`dex:explanation`（14 个 error），rubric 不计分；baseline skill（core/cli.md）写的是 visualizer 不支持 Java，所以 skill 没要求加这些 directive。
- rubric 没覆盖到的（好的方面）：处理了检查之后库存变少的竞态（`endingOutcome` 标 REFUSED，撤销已做的 stage）；还带了一个集成测试文件。
- rubric 没覆盖到的（小问题）：Step 类上没有 `dex:group`/`dex:explanation`，Dex Web 的 Flow 图不能用；`reached-stage` 在 `CheckStock` 里就设成 1，比实际发出 dispatch 早一步，不过因为撤销一个从未执行的操作是 no-op，结果不受影响。
- 如果按 dex-app-builder/references/fdg-authoring.md 给每个 Step 加上 directive，visualize 就能通过。
- 14/14
