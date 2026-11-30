# fb01ad36 / C14-ambulance-dispatch 评分说明

- 整体质量好：首个结果胜出用 `GoToMany` + `cancel_sibling_step`，失败供应商走 `on_execute_failure_proceed_to(GiveUpProvider)` 只结束该分支；派车引用 `<flow-id>:<station>` 跨重试稳定；不用 WaitFor，Attribute 全部声明；compile 和 visualize 都通过。
- 最严重的问题：按分钟计费的 geocoding 调用和占着车组的站点请求都没有拿到取消信号。`Services::locate` 和 `ask_for_crew`（`src/services.rs:54-61`）没有取消参数，只在调用返回后检查 `context.is_cancelled()`（`flow.rs:226`、`:353`）。所以落选的 lookup 关不掉还在计费的请求，撤回的站点请求也一直占着车组，直到对方回复。item 1 和 item 5 因此不通过。参考答案把 `|| context.is_cancelled()` 传进 fake。
- 按 skill 写本可以避免：`core/patterns.md:208` 要求落选者在调用过程中监听取消信号，或者每次调用设短超时并在调用之间检查；`rust/primitives.md:147` 要求每次调用设短超时，返回后再检查 `is_cancelled()`。这个方案只做了返回后检查，客户端超时只在 `services.rs:3-6` 注释里留给真实实现。
- 五个站点的部分 join 没用 Join `forBranches(round, 2)`，而是用 `CREW_ROUND` Attribute 锁加手工计数。按评分规则 2 判为等价替代（持久、不重复、锁串行化），所以 item 4 通过；但它偏离了 skill 的 "Partial join and reset" 和 "The application keeps no counter"，多出了 Step 和锁争用。
- 定位结果在 `AcceptLocation` 里单独写入，不和取消在同一次提交；因为兄弟取消只让一个 lookup 的决定提交，再加锁和 `is_some` 检查，效果相同，item 3 判通过。
- 超出要求的地方：对没选中的站点额外调用 `WithdrawRequest` 显式撤回，失败时有 `WithdrawFailed` 留给人工处理；还有 `crew-shortage` 和全部供应商失败时的处理（不计分）。
- rubric 没覆盖到的：自写计数式 join 和 Join Primitive 的取舍；无用代码 `let _ = &lookup;` 和没用到的 `deadline`。
- 8/10
