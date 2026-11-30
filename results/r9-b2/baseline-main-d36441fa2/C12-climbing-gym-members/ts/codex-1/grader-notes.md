# C12 评分备注 (632c3b4e)

- 整体质量高：每个 gym 一个长期 Flow（`climbing-gym-<gymId>`，无 Flow timeout），关闭时 `closeGym` RPC 写 `closing` 并向 Channel 发 close，唯一的写 Step 处理完已接收的 check-in 后 `gracefulComplete`，整体关闭。compile 与 visualize 均通过，demo 覆盖并发写、规范化查找、跨 chunk 稳定分页和关闭。
- 成员目录采用 rubric 认可的等价方案：每个成员一个 AttributeMap instance（key 为规范化卡号的 base64url），controller 通过 `invokeRPCWithOptions` 精确 lock+load 该 instance，并额外加了 `expectedRevision` 乐观检查；查找用 `client.getAttributes(members.instance(key))`，不扫描。
- check-in 日志没有在 RPC 里直接改 `current`，而是 RPC 在 `submitted` 锁下分配序号、发布到 Channel，由唯一的 `RecordGymCheckIns` Step 批量追加并在同一次提交中归档满 100 条的 chunk。这正是 skill patterns.md「Sequentially chunked AttributeMap」中对频繁并发追加者推荐的路线，保证不丢、不重（requestId 去重）、有序。
- 分页游标用绝对序号边界 `{gymId, end}`，在追加型数据上可重复读出同一页；首页可能跨两个 chunk，rubric 允许。
- 最严重的 Dex 规则问题：无硬性违规。较小问题：所有 check-in 共用单一 `submitted` 锁，controller 只重试 10 次，极端并发下可能把锁冲突抛给前台；游标不是 skill 建议的「chunk 边界的定宽数字 token」；日志总量不设上限（rubric 明确不计分，README 已说明把 `maxFlowStateBytes` 提到 2 GiB）。
- 命名上使用了 `normalizeCard`（Dex 仓库规则禁止 normalize 命名，但这不是 skill 规则，不扣分）。
- rubric 未覆盖的优点：`closing` 与 `submitted` 在同一锁下读写，保证 close 之后不会再有 check-in 进入 Channel；关闭后成员与日志仍可读。rubric 未覆盖的风险：成员写的锁只在 controller 的调用选项里声明，RPC 注册时没有声明，任何绕过 controller 的调用者都不受保护（skill attribute.md「Locks are cooperative」已提示）。
- 无失败项，因此无需对照 skill 指出可避免的失败。

rubric_passed/rubric_total: 9/9
