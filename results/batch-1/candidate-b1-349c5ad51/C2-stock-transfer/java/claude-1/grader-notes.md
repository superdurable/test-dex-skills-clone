# 98069eb6 grader notes

- 整体质量：很好。Step 都用领域名命名，四个 stage 各自 1 小时 retry，统一 proceed 到 `ReverseAndFail`（1 天 retry，再失败进 `RecordReversalIncomplete`）。用 `reached-stage` Attribute 记录已经发出的 stage，按倒序撤销，正在执行的那个不确定 stage 也会撤销。每个操作和每次撤销都有稳定的 reference：`transferId:stage[:reverse]`。compile 和 visualize 都通过，还带有 indexed Attribute 和 Dex Web 的 Summary/Display RPC。
- 没发现 Dex 规则违反。recovery Step 声明成 `Step<Void>`，proceed-to 传进来的输入会被 Jackson 解成 null，能用，但和 skill 里“recovery Step 用同样的输入类型”的写法不一致。
- rubric 没覆盖到的（好的方面）：处理了检查和扣库存之间库存变少的竞态（`ReverseAndRefuse`，撤销已做的 stage 后标 REFUSED）；`WarehouseService` 写明了撤销一个从未执行的 reference 是 no-op 的约定。
- rubric 没覆盖到的（小问题）：几个 reversal Step 的 `dex:group` 放在了 "destination" 组里，在图上的语义不太准确；输入依赖 start 时的 `addAttribute(flow.request, ...)`，如果不是从这个 controller 启动，`request` 会是 null。
- 14/14
