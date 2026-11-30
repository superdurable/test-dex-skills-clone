# 28524ddc / C13-archive-digitization 评分笔记

- 总体质量高：一个 Flow、`go_to_many` 启动两个独立 Step 类型（`RecognizeBoxText`、`CorrectBoxColors`），每次 Execute 处理一个 box 并 `go_to` 自身；暂停用 WaitFor 的 `Timer` 与 stop Channel 的 `any_of`；stop RPC 写 `stop-requested` Attribute 并发布两个 Channel；两个分支都 `graceful_complete`；compile 和 visualize 均通过。
- 服务调用使用提供的 HTTP 服务，reference 为 `<flowId>-<kind>-box-<n>`，services-summary 无重复 apply、无多 reference；唯一一次 400 是缺参数的手动探测。
- 最严重的 Dex 规则问题（未扣分）：`BeginDigitization`（src/digitization.rs:113）把 `stop-requested` 重置为 `false`，与 stop RPC 无锁并发；若 stop 在 Begin 的 Execute 进行中提交，会被覆盖，状态里 `stop_requested` 显示 false，box 1 仍会运行，要到 box 2 的 WaitFor 消费 Channel 才停下。初始值本不需要写，或用 Attribute lock 即可避免。
- 设计亮点（rubric 未覆盖）：失败路由用 Step input 里的 `failed_calls` 做持久上限（60 次），每次重试前也走 1 分钟暂停，且 stop 可以唤醒暂停；HTTP 客户端设置了 30 分钟超时（阻塞 I/O 无法响应取消，此处已有客户端超时）。
- 小问题：`stopped_early` 把 `failed` 也算作提前停止，语义混合，但对档案员有用；`execute_load_channel` 加载了 Channel 却未在 Execute 中读取，冗余。模块名 `runtime`/类型 `Runtime` 违反仓库命名偏好，但对应用代码不计分。
- Execute 依赖 `has_any_timer_fired()` 判断是否被 stop Channel 唤醒，依据 SDK 1.45.9 `context.rs:388` 的语义正确，且有 Attribute 检查兜底。
- 对应 skill 指引：初始化 Attribute 时避免与 RPC 写同一 Attribute 产生竞态（Attribute lock / 只由 RPC 写 stop 标志）可消除上述问题。

rubric_passed/rubric_total: 11/11
