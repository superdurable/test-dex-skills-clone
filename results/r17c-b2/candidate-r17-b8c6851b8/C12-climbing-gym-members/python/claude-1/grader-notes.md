# f7ee56f2 / C12-climbing-gym-members 评分笔记

- 整体质量：设计正确、简洁。一个 gym 一个 `GymFlow`（`gym-<id>`），成员用每卡一个 AttributeMap instance（rubric 认可的等价方案），controller 通过 `RPCInvokeOptions` 锁并加载该 instance；check-in 用 `log-next-seq` + `log-current/current` + 不可变的 `log-chunk/<index>`，满 100 条在同一 RPC 内归档；分页用绝对序号 cursor，较旧的页稳定。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败。Step `GymOpen`（`gymapp/flow.py:115`）缺少 `dex:group` 和 `dex:explanation` 指令（skills `references/core/cli.md:42` 写明这是阻断性的 analyzer 错误）。rubric 不计分，但客观检查不通过。
- 次要问题：`members` 的写入只依赖调用方传入的锁，定义上没有声明 `writes_require_lock`（analyzer 警告 `lock_requirement_not_declared`，`flow.py:97`）；不经过 `member_options` 直接调用 RPC 时，读改写不带锁。参考答案同样由调用方加锁，因此不扣分。
- 不同于参考答案的实现：查成员和分页都用 Client `get_attributes` 按确切 instance 读取，没有写读 RPC；一次只读已提交的状态，保证与参考答案相同，判为通过。分页可以跨两个 chunk，rubric 明确允许。
- check-in 时间在 RPC 内读 Worker 时钟（`flow.py:186`，README 称为 Server-side，并不准确）。skills `SKILL.md:235` 允许这样做；RPC 带锁并有 request ID，重试会返回记录下的回复，不会重复追加。
- rubric 没覆盖的地方：好的方面，`update_member` 只改传入的字段，两个并发修改都不会丢；retry 复用同一个 request ID；已关闭的 gym 不能重新打开，README 写明了这一点。不好的方面，`get_member` 在 gym 关闭后仍会读到已关闭的 run。
- 依照 skills 能避免的问题：按 `references/core/cli.md` 和 `references/fdg-authoring.md` 给每个本地 Step 加 `dex:group`/`dex:explanation`，visualize 就能通过；按 `SKILL.md:108` 和 `references/core/testing.md:18`，给 `members` 声明写入必须持锁，就能消除警告。

rubric_passed/rubric_total = 9/9
