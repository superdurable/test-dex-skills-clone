# 8ac27cc6 / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个长期运行的 `ClimbingGymFlow`（Flow ID `climbing-gym-<gymId>`，无 Flow timeout），通过 `requestClosure` RPC 发 Channel 消息、`AwaitGymClosure` 用 `gracefulComplete` 整体关闭；compile 和 visualize 均通过。
- 会员目录采用 rubric 认可的等价方案：每个会员一个 AttributeMap instance（名字为规范化卡号的 `encodeURIComponent`），controller 用 `lockAttributeMapInstances` + `loadAttributeMapInstances` 只锁、只加载这个 instance，没有扫描；同一会员的并发更新额外有 `expectedRevision` 乐观检查，失败方得到 lock conflict 或 `stale` 后重试，两个改动都保留。
- check-in 日志是标准的顺序分块：`log-head` 状态 Attribute + `active` chunk，满 100 条在同一次 RPC 中封存为不可变的 `String(index)` instance；所有写入方共用 `logHead.lock()` 串行化，chunk 本身不另加锁，符合「锁是协作式的，所有写入方声明同一个锁」的规则。
- 分页用 `Client.getAttributes` 精确读取 head、active 和至多两个封存 chunk，游标锚定绝对 sequence，旧页稳定、重读一致；不是读 RPC，但保证相同（只读有限个 instance，不枚举整个 map），按机制等价判过。
- 时间由 controller 的时钟传入 RPC，Flow 内不读时钟，并用 `Math.max` 保证时间非递减；check-in 不校验会员是否存在（rubric 列为可接受）。
- 最严重的 Dex 规则问题：无实质违规。小瑕疵：会员 RPC 本身不声明锁，依赖调用方传入锁选项（与参考答案同样做法，但若有其他调用方绕过 controller 就失去保护，属于 skill 所说的协作式锁风险）；函数名 `normalizeCard` 用了 Dex 仓库禁止的 `normalize` 词（该规则针对 Dex 仓库，不计分）。
- rubric 未覆盖的点：好的方面有 `dex-dev.yaml` 把单 run 状态上限调到 2 GiB 并在 README 说明容量（rubric 明确不计分）、`openGym` 用稳定 request ID + `ignoreAlreadyStarted` 让重试返回同一 run、`recordCheckIn` 用 request ID 去重并对 lock conflict 做有界退避重试；rubric 没检查 lookup 和分页走 Client 读而非 RPC 的情况，这里不影响保证。
- 无失败项，无需额外 skill 指引；若要进一步加固，可遵循 `core/attribute.md` 「Every writer that must be serialized declares the same lock」把锁声明放在 RPC 内部能强制的位置或在文档中注明调用约定（已在 README 隐含说明）。

rubric_passed/rubric_total: 9/9
