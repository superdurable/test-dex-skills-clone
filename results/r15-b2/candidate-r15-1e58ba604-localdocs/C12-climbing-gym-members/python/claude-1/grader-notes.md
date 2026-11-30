# C12 bebf188b 评分备注

- 总体：Python 实现完整、能编译，API 用法都对得上 `dex-python-sdk` 1.45.17（`RPCInvokeOptions.lock_attribute_map_instances`、`AsyncClient.get_attributes` 读单个 map instance、`Attribute[int]` 未写时读到 0）。会员目录用"每个会员一个 map instance"的等价方案，card 规范化、实例级锁、lock conflict 重试都正确。
- 最严重的 Dex 规则问题：为了避开单个 run 的状态上限，check-in 日志被拆到多个 `LogSegmentFlow`。启动由 gym Flow 的 Step 持久地完成，但关闭由调用方在 `close_gym`（`gymdir/app.py:70-79`）里先停 gym run、再按估算的数量逐个停 segment run。gym 不能作为一个整体关闭，调用方中途失败就会留下打开的 segment，所以第 1 项不通过。
- 拆分还违反了 Flow 边界规则：每批 check-in 都要从 gym Flow 向 segment Flow 发一次会改状态的 RPC（`flows.py:159`），属于"两个 Flow 在频繁事件上互相调用"（`dex-app-builder/references/core/flow.md` 的第 4 个边界问题和 215 行，`verification-handoff.md:215`）。
- `dexcli visualize` 失败（gym 有 6 个 error，segment 有 2 个）：`ApplyCheckIns` 把 receiver 传了出去（`dynamic_class`），`go_to(self, ...)` 目标无法解析，两个 Step 缺 `dex:group`/`dex:explanation`，`without_start_step()` 不能被分析。违反 SKILL.md:495 "交付前修掉所有 visualize error"。
- check-in 先发到 Channel，再由单一 applier Step 编号，所以 RPC 只返回 "accepted"，日志是最终一致的。关 gym 时 Channel 里还没处理的 check-in 会被丢掉。Channel 满了 check-in 会被拒，README 写了这一点。rubric 没考察"关闭时丢掉已接受的 check-in"。
- 小问题：`close_gym` 捕获 `get_attributes` 的 `FlowNotActiveOrNotFoundError`，但这个方法不会抛它（`python/error-handling.md:92`）；`StopFlowOptions()` 默认是 cancel，gym 以 canceled 结束，不是 completed；`members` 写入方没有声明 `writes_require_lock`（analyzer 给了 warning），锁全靠调用方自觉。
- rubric 漏掉的地方：没考察 visualize 是否通过，也没考察跨 Flow 的频繁调用。好的一面：这份方案正视了 `maxFlowStateBytes` 容量问题，rubric 对此不计分。
- 怎样避免：按 `core/flow.md` 的边界问题把日志留在 gym Flow 内（参考答案用一个 Flow 加 sequential chunks）；如果非拆不可，就让 gym Flow 在自己的关闭路径里停掉它拥有的 child（参考 "Cancel with child Flows" 模式），不要让调用方一个个去停；再按 fdg-authoring 规则修掉 visualize 的 error。

rubric_passed/rubric_total: 8/9
