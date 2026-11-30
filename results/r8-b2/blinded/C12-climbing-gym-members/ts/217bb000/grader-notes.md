# 217bb000 / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个长期 `Gym` Flow，`members` 用每个规范化卡号一个 AttributeMap instance（rubric 第 2 项允许的等价方案），写入只 lock/load 该 instance；check-in 日志用 active chunk + 100 条不可变归档 chunk，分页以 sequence 为锚点，重读稳定。compile 与 visualize 均通过。
- 设计差异：check-in 不是在 RPC 内直接写 chunk，而是 `addCheckIn` 在 `admission` lock 下分配 sequence 并发布到 FIFO Channel `logCommands`，由 `ProcessGymLog` Step 逐条写入；有 requestId 去重和顺序校验，判定为保证等价。关闭时用 close 标记排在已接受的 check-in 之后，排空后 `forceComplete`，处理得当。
- 分页用 Client `getAttributes` 读取确定的 chunk instance，而不是 rubric 写的 read RPC；没有枚举整个 map，判为等价通过。
- 最严重的 Dex 规则问题：无明显违规。次要问题：`registerMember`/`updateMember` 自身没有在 `@rpc` 上声明 lock，正确性依赖调用方传入 `lockAttributeMapInstances`（参考答案同样如此）；`closeGym` 与成员写入不互斥，关闭过程中已在执行的成员写入仍可完成（README 已说明）。
- 每个 check-in 一次 Step 执行，长期运行的 run 历史会持续增长；skill 的 "Sequentially chunked AttributeMap" 建议长期 Flow 删除或归档旧 chunk 来限制总量，本方案未做，但 rubric 明确不评容量问题。方案提供了 `dex-server.yaml` 提高单 run 状态上限，比参考答案更周到。
- rubric 未覆盖：成员写入的乐观 revision 校验（加分）、gym 隔离和重复 open 幂等（demo 已验证）、Channel 异步写入导致 check-in 返回后到出现在分页之间有延迟（提供 `waitForCheckIn`）。
- 无失败项，无需额外 skill 指引。

rubric: 9/9
