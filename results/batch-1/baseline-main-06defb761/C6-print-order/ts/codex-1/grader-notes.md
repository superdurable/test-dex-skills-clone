# 0eeaa9ac 评分笔记（TypeScript）

- 整体质量：高。标准 Join fork / endBranch / forAllBranches；controller 用 describeFlow + Attribute 读，并处理 describe 与完成之间的竞态（重读一次）。
- 最严重的 Dex 规则问题：visualize 报 2 个 `dynamic_class` error（src/order.ts:33,39）：RenderPhoto 通过构造函数注入的函数字段 `this.render(...)` 调用渲染服务，分析器无法证明类结构，FDG 2.0 图无法生成。
- 其他：没有重试耗尽后的分支处理（未设 executeFailure），一张照片耗尽一小时重试后按默认失败处理整个 run；订单状态由 describe 得到 "failed"，可以接受。Flow ID 用 sha256(orderId)，员工只能用 controller 返回的 ID 查询，不便直接按订单号查找。
- rubric 未覆盖：visualize 能否通过；重试耗尽后的终态。
- 可避免的失败：遵循 dex-sdk typescript.md 中 visualize 对 TS 类的限制（Step 对象只读字段、注册、作为目标），把渲染函数改为模块级函数或在类中声明为方法即可。

11/11
