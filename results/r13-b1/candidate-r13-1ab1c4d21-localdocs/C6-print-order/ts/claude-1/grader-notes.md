# a310c2f9 / C6-print-order 评分笔记

- 总体质量高：Join `fork` + `goToMany` 每张照片一个 `RenderPhoto` 分支，`forAllBranches(round)` 等待全部，`endBranch` 每分支只报一次结果，`AwaitRenders` 按 index 去重后生成 summary 并 `gracefulComplete`；设计与参考答案基本一致。
- render 调用在 Execute 里，`executeRetry.totalDurationMs` 1 小时，method 和 heartbeat timeout 都是 6 分钟（覆盖 5 分钟的静默调用），传了 `context.cancellationSignal`；重试耗尽走 `ExecuteFailure.proceedTo(PhotoRenderFailed)`，失败也会结束分支，不会卡住其他照片。
- services-log 佐证：注入的两次 503 只让 P-4、P-5 各重发一次，其他照片没有重复渲染，`applied_more_than_once` 为空。
- 最严重的 Dex 规则问题：`dexcli visualize` 未通过。harness 结果是 `error`（workspace 的 devDependency 是 `typescript ^7.0.2`，analyzer 找不到可用的 TypeScript 编译器 API）；我在临时副本里装 `typescript@5.9.3` 重跑，得到 `valid: false`，两个 `dynamic_class` error：`RenderPhoto` 通过构造参数里的函数字段 `this.renderer()` 调用依赖，analyzer 无法证明类的方法集合。rubric 未覆盖这一点。
- 对应 skill 指引：`dex-app-builder/SKILL.md` 要求交付前修掉所有 `dexcli visualize` error 诊断；把 renderer 注入成对象实例（或在类上声明方法）即可避免，另外应使用 analyzer 支持的 TypeScript 5.x。
- 小问题（未计分）：`HttpRenderClient` 的单次调用超时 `AbortSignal.timeout(5 min)` 恰好等于文档的最大延迟，接近 5 分钟的正常 render 可能被截断后重试；建议留出余量。
- 小问题（未计分）：有照片最终失败时 `AwaitRenders` 直接 `forceFail` 整个订单，不产出 summary，题目没要求失败路径，可以接受；`getOrder` 在 Attribute 缺失时默认返回 `rendering`。
- rubric 漏掉的好处：start 用了 `requestId` + `ignoreAlreadyStarted`，重复提交幂等；输入 codec 校验 1 到 200 张照片。

rubric_passed/rubric_total: 11/11
